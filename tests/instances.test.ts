import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import type { FastifyInstance } from 'fastify'
import releasePackage from '../package.json' with { type: 'json' }
import { nextInstance, pointSocket, readReport, unitOf, writeHold } from '../deploy/instances.ts'
import { readStage, releaseOf, releaseWhenAsked, startHeld } from '../server/hold.ts'

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'op-instances-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const expected = { attempt: 'one', pid: process.pid, version: releasePackage.version }

test('an instance is numbered after every instance already named, and nothing else is a name', () => {
  assert.equal(nextInstance('1.2.3', []), '1.2.3-1')
  const files = ['openpassword-broker-1.2.2-4.service', 'openpassword-web-1.2.3-7.service', 'openpassword-broker.service']
  assert.equal(nextInstance('1.2.2', files), '1.2.2-8')
  assert.equal(unitOf('web', '1.2.3-8'), 'openpassword-web-1.2.3-8.service')
  for (const bad of ['1.2.3', '1.2.3-0', '1.2.3-01', '../1.2.3-1', '1.2.3-1.service', '1.2.3-1\n'])
    assert.throws(() => unitOf('broker', bad), { code: 'instance_name_invalid' }, JSON.stringify(bad))
  assert.throws(() => nextInstance('latest', []), { code: 'instance_name_invalid' })
})

test('the broker reads every stage the updater writes, whatever the umask', (t) => {
  const previous = process.umask(0o077)
  t.after(() => void process.umask(previous))
  const hold = join(scratch(t), 'hold')
  writeHold(hold, { stage: 'wait' })
  assert.deepEqual(readStage(hold), { stage: 'wait' })
  assert.equal(statSync(hold).mode & 0o777, 0o644)
  writeHold(hold, { stage: 'prove', attempt: 'one' })
  assert.deepEqual(readStage(hold), { stage: 'prove', attempt: 'one' })
  writeHold(hold, { stage: 'release', attempt: 'two' })
  assert.equal(releaseOf(readFileSync(hold, 'utf8')), 'two')
  assert.deepEqual(readStage(hold), { stage: 'wait' })
  assert.throws(() => writeHold(hold, { stage: 'prove', attempt: 'two words' }), { code: 'attempt_invalid' })
  assert.equal(releaseOf(readFileSync(hold, 'utf8')), 'two')
  writeHold(hold, { stage: 'open' })
  assert.equal(existsSync(hold), false)
  assert.deepEqual(readStage(hold), { stage: 'open' })
})

test('the proof a held broker writes is accepted for that attempt, process and release only', async (t) => {
  const dir = scratch(t),
    hold = join(dir, 'hold'),
    proof = join(dir, 'proof')
  writeHold(hold, { stage: 'prove', attempt: 'one' })
  const api = {
    inject: async () => ({ json: () => ({ status: 'ok' }) }),
    close: async () => {},
  } as unknown as FastifyInstance
  const stop = new AbortController()
  const held = startHeld({
    holdFile: hold,
    proofFile: proof,
    stop: stop.signal,
    open: () => api,
    accept: async () => {},
  })
  t.after(async () => {
    stop.abort()
    await held
  })
  const until = Date.now() + 5000
  while (!readReport(proof, expected) && Date.now() < until) await sleep(10)
  assert.equal(readReport(proof, expected)?.status, 'ok')
  for (const other of [{ attempt: 'two' }, { pid: process.pid + 1 }, { version: '0.0.0' }])
    assert.equal(readReport(proof, { ...expected, ...other }), null, JSON.stringify(other))
})

test('the report of a release is accepted', async (t) => {
  const dir = scratch(t),
    hold = join(dir, 'hold'),
    proof = join(dir, 'proof')
  writeHold(hold, { stage: 'release', attempt: 'one' })
  const released = await releaseWhenAsked({
    holdFile: hold,
    proofFile: proof,
    release: async () => ({ running: 2, finished: Promise.resolve() }),
    stop: AbortSignal.timeout(5000),
  })
  assert.equal(released, true)
  const report = readReport(proof, expected)
  assert.equal(report?.status, 'released')
  assert.equal(report?.running, 2)
})

test('a report that is a link, too large or not a report is not read', (t) => {
  const dir = scratch(t),
    real = join(dir, 'real'),
    link = join(dir, 'link'),
    other = join(dir, 'other')
  const report = { status: 'ok', ...expected }
  writeFileSync(real, JSON.stringify(report))
  assert.deepEqual(readReport(real, expected), report)
  symlinkSync(real, link)
  assert.equal(readReport(link, expected), null)
  for (const text of ['', 'null', '[]', '{', JSON.stringify({ ...report, status: 'serving' })]) {
    writeFileSync(other, text)
    assert.equal(readReport(other, expected), null, text)
  }
  writeFileSync(other, JSON.stringify({ ...report, detail: 'x'.repeat(70000) }))
  assert.equal(readReport(other, expected), null)
  assert.equal(readReport(dir, expected), null)
  assert.equal(readReport(join(dir, 'absent'), expected), null)
})

test('a socket is pointed at one instance, and again at the next', (t) => {
  const dir = scratch(t)
  pointSocket(dir, 'broker', '1.2.3-1')
  pointSocket(dir, 'broker', '1.2.4-2')
  assert.equal(readFileSync(join(dir, 'serving.conf'), 'utf8'), '[Socket]\nService=openpassword-broker-1.2.4-2.service\n')
  assert.throws(() => pointSocket(dir, 'broker', 'x\n[Service]'), { code: 'instance_name_invalid' })
})

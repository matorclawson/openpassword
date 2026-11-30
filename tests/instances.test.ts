import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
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
// Here the test's own user stands beside root.
const owners = [0, process.getuid!()]
const read = (file: string, wanted = expected) => readReport(file, wanted, owners)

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
  while (!read(proof) && Date.now() < until) await sleep(10)
  assert.equal(read(proof)?.status, 'ok')
  for (const other of [{ attempt: 'two' }, { pid: process.pid + 1 }, { version: '0.0.0' }])
    assert.equal(read(proof, { ...expected, ...other }), null, JSON.stringify(other))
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
  assert.deepEqual(read(proof), { ...expected, status: 'released', running: 2 })
})

test('a report that is a link, too large or not a report is not read', (t) => {
  const dir = scratch(t),
    real = join(dir, 'real'),
    link = join(dir, 'link'),
    other = join(dir, 'other')
  const report = { status: 'ok', ...expected }
  writeFileSync(real, JSON.stringify(report))
  assert.deepEqual(read(real), report)
  symlinkSync(real, link)
  assert.equal(read(link), null)
  for (const text of ['', 'null', '[]', '{', JSON.stringify({ ...report, status: 'serving' })]) {
    writeFileSync(other, text)
    assert.equal(read(other), null, text)
  }
  // The limit is on what is read: exactly 65536 bytes are accepted, one more is not.
  const padded = JSON.stringify(report).padEnd(65536, ' ')
  writeFileSync(other, padded)
  assert.deepEqual(read(other), report)
  writeFileSync(other, padded + ' ')
  assert.equal(read(other), null)
  assert.equal(read(dir), null)
  assert.equal(read(join(dir, 'absent')), null)
})

test('a report carries only the fields of its status, each of its type', (t) => {
  const file = join(scratch(t), 'proof')
  const written = (fields: object) => {
    writeFileSync(file, JSON.stringify({ ...expected, ...fields }))
    return read(file)
  }
  assert.deepEqual(written({ status: 'ok', running: 'x', more: 1 }), { ...expected, status: 'ok' })
  for (const whole of [
    { status: 'failed' },
    { status: 'failed', detail: 'why' },
    { status: 'released', running: 0 },
    { status: 'refused', code: 'handover_repeated', detail: 'why' },
  ])
    assert.deepEqual(written(whole), { ...expected, ...whole })
  for (const wrong of [
    { status: 'failed', detail: 1 },
    { status: 'released' },
    { status: 'released', running: '0' },
    { status: 'released', running: -1 },
    { status: 'released', running: 1.5 },
    { status: 'refused', code: 1 },
    { status: 'refused', detail: null },
  ])
    assert.equal(written(wrong), null, JSON.stringify(wrong))
})

test('a report below a directory that others can change is refused', (t) => {
  const dir = scratch(t),
    open = join(dir, 'open'),
    own = join(open, 'instance')
  mkdirSync(own, { recursive: true })
  writeFileSync(join(own, 'proof'), JSON.stringify({ ...expected, status: 'ok' }))
  assert.equal(read(join(own, 'proof'))?.status, 'ok')
  chmodSync(open, 0o777)
  assert.throws(() => read(join(own, 'proof')), { code: 'report_path_untrusted' })
  // A name that leads there through a trusted directory is refused too.
  symlinkSync(own, join(dir, 'link'))
  assert.throws(() => read(join(dir, 'link', 'proof')), { code: 'report_path_untrusted' })
  chmodSync(open, 0o755)
  // Root alone is trusted unless the caller says otherwise.
  if (process.getuid!() !== 0)
    assert.throws(() => readReport(join(own, 'proof'), expected), { code: 'report_path_untrusted' })
})

test('a socket is pointed at one instance, and again at the next', (t) => {
  const dir = scratch(t)
  pointSocket(dir, 'broker', '1.2.3-1')
  pointSocket(dir, 'broker', '1.2.4-2')
  assert.equal(readFileSync(join(dir, 'serving.conf'), 'utf8'), '[Socket]\nService=openpassword-broker-1.2.4-2.service\n')
  assert.throws(() => pointSocket(dir, 'broker', 'x\n[Service]'), { code: 'instance_name_invalid' })
})

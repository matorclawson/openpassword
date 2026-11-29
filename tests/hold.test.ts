import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { FastifyInstance } from 'fastify'
import { startHeld } from '../server/hold.ts'

// A stand-in broker: counts what the hold does to it.
function setup(t: TestContext, health: () => Promise<string>) {
  const dir = mkdtempSync(join(tmpdir(), 'op-stage-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const hold = join(dir, 'hold'),
    proof = join(dir, 'proof')
  const seen = { opened: 0, accepted: 0, closed: 0, checked: 0 }
  const api = {
    inject: async () => {
      seen.checked++
      const status = await health()
      return { json: () => ({ status }) }
    },
    close: async () => void seen.closed++,
  } as unknown as FastifyInstance
  const start = (options: { proofFile?: string; healthyMs?: number } = {}) =>
    startHeld({
      holdFile: hold,
      proofFile: proof,
      stop: new AbortController().signal,
      open: () => (seen.opened++, api),
      accept: async () => void seen.accepted++,
      ...options,
    })
  return { hold, proof, seen, api, start }
}

test('an attempt withdrawn while it is checked gets no proof, and the broker lets go', async (t) => {
  const b = setup(t, async () => {
    writeFileSync(b.hold, 'wait')
    return 'ok'
  })
  writeFileSync(b.hold, 'prove a')
  assert.equal(await b.start(), undefined)
  assert.equal(existsSync(b.proof), false)
  assert.deepEqual({ ...b.seen, checked: 0 }, { opened: 1, accepted: 0, closed: 1, checked: 0 })
})

test('a failed proof names its attempt, and a report that cannot be written still closes the broker', async (t) => {
  const b = setup(t, async () => 'starting')
  writeFileSync(b.hold, 'prove a')
  await assert.rejects(b.start({ healthyMs: 100 }), /did not become healthy/)
  const report = JSON.parse(readFileSync(b.proof, 'utf8'))
  assert.deepEqual([report.status, report.attempt], ['failed', 'a'])
  assert.equal(b.seen.closed, 1)
  await assert.rejects(b.start({ healthyMs: 100, proofFile: join(b.proof + '-missing', 'proof') }), /did not become healthy/)
  assert.equal(b.seen.closed, 2)
})

test('a health check that never answers ends at the deadline', async (t) => {
  const b = setup(t, () => new Promise<string>(() => {}))
  writeFileSync(b.hold, 'prove a')
  await assert.rejects(b.start({ healthyMs: 100 }), /did not become healthy/)
})

test('a broker that was never asked to prove writes no report when it fails to open', async (t) => {
  const b = setup(t, async () => 'ok')
  await assert.rejects(
    startHeld({
      holdFile: b.hold,
      proofFile: b.proof,
      stop: new AbortController().signal,
      open: () => {
        throw Error('no vault')
      },
      accept: async () => {},
    }),
    /no vault/,
  )
  assert.equal(existsSync(b.proof), false)
})

test('a close that fails after a withdrawal writes no failure for the cancelled attempt', async (t) => {
  const b = setup(t, async () => {
    writeFileSync(b.hold, 'wait')
    return 'ok'
  })
  b.api.close = (async () => {
    throw Error('close failed')
  }) as unknown as FastifyInstance['close']
  writeFileSync(b.hold, 'prove a')
  await assert.rejects(b.start(), /close failed/)
  assert.equal(existsSync(b.proof), false)
})

test('a health answer that cannot be read counts as unhealthy', async (t) => {
  const b = setup(t, async () => 'ok')
  b.api.inject = (async () => ({
    json: () => {
      throw Error('not JSON')
    },
  })) as unknown as FastifyInstance['inject']
  writeFileSync(b.hold, 'prove a')
  await assert.rejects(b.start({ healthyMs: 100 }), /did not become healthy/)
  assert.equal(b.seen.closed, 1)
})

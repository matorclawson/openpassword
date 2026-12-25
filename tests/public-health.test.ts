import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { GET } from '../app/health/route.ts'

test("the console's /health says ok and the release, and nothing else the broker knows", async (t) => {
  let answer = ''
  const broker = createServer((req, res) => res.writeHead(req.url === '/health' ? 200 : 404).end(answer))
  await new Promise<void>((done) => broker.listen(0, '127.0.0.1', done))
  const before = process.env.OPENPASSWORD_PORT
  process.env.OPENPASSWORD_PORT = String((broker.address() as AddressInfo).port)
  t.after(() => {
    broker.close()
    if (before === undefined) delete process.env.OPENPASSWORD_PORT
    else process.env.OPENPASSWORD_PORT = before
  })
  const ask = async () => {
    const res = await GET()
    assert.equal(res.headers.get('cache-control'), 'no-store')
    return [res.status, await res.json()]
  }
  const release = { version: 'v1.2.3', commit: 'a'.repeat(40), released_at: '2026-01-02T03:04:05.000Z' }
  const build = { state: 'packaged', version: '1.2.3', commit: release.commit }
  const unknown = { version: null, commit: null, released_at: null }

  answer = JSON.stringify({ status: 'ok', in_flight: 7, ...release, build })
  assert.deepEqual(await ask(), [200, { ok: true, status: 'ok', ...release }])
  for (const status of ['draining', 'starting', 'released']) {
    answer = JSON.stringify({ status, ...release, build })
    assert.deepEqual(await ask(), [503, { ok: false, status: 'unavailable', ...release }], status)
  }
  answer = 'not a broker'
  assert.deepEqual(await ask(), [503, { ok: false, status: 'unavailable', ...unknown }])
  broker.closeAllConnections()
  await new Promise((done) => broker.close(done))
  assert.deepEqual(await ask(), [503, { ok: false, status: 'unavailable', ...unknown }])
})

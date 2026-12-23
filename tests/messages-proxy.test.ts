import test from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { serveProxy } from '../packages/cli/proxy.ts'

test('the proxy takes its key as a bearer token or as x-api-key, and serves /v1/messages', async (t) => {
  let port = 0
  serveProxy(
    'http://127.0.0.1:1',
    { port: 0, bind: '127.0.0.1', names: [] },
    'opx_example',
    (bound) => {
      port = bound
      return () => {}
    },
    async () => {
      throw Object.assign(new Error('no grant'), { status: 403 })
    },
  )
  while (!port) await new Promise((r) => setTimeout(r, 20))
  t.after(() => process.emit('SIGTERM'))
  const ask = (path: string, method: string, headers: Record<string, string>) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method, headers: { host: '127.0.0.1:' + port, ...headers } }, (res) => {
        let body = ''
        res.on('data', (c) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      })
      req.on('error', reject).end(method === 'POST' ? '{}' : undefined)
    })
  const keyRefused = /Give this proxy/
  // No key, or another one, is refused before anything else.
  assert.match((await ask('/v1/messages', 'POST', {})).body, keyRefused)
  assert.match((await ask('/v1/messages', 'POST', { 'x-api-key': 'opx_other' })).body, keyRefused)
  // The right key, either way, gets past the key check: the grant (here, refused) is the next thing asked.
  for (const headers of [{ 'x-api-key': 'opx_example' }, { authorization: 'Bearer opx_example' }] as Record<string, string>[]) {
    const res = await ask('/v1/messages', 'POST', headers)
    assert.equal(res.status, 401)
    assert.match(res.body, /no longer available/)
  }
  // Not a route it serves.
  assert.equal((await ask('/v1/messages', 'GET', { 'x-api-key': 'opx_example' })).status, 404)
  assert.equal((await ask('/v1/messages/count_tokens', 'POST', { 'x-api-key': 'opx_example' })).status, 404)
})

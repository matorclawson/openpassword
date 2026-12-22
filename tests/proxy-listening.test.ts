import test from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { proxyListening, serveProxy } from '../packages/cli/proxy.ts'

test('the proxy listens on loopback unless told one private address, and never on every address', () => {
  assert.deepEqual(proxyListening([]), { port: 0, bind: '127.0.0.1', names: [] })
  assert.deepEqual(proxyListening(['4180']), { port: 4180, bind: '127.0.0.1', names: [] })
  assert.deepEqual(
    proxyListening(['4180', '--bind', '172.17.0.1', '--host-name', 'host.docker.internal']),
    { port: 4180, bind: '172.17.0.1', names: ['host.docker.internal'] },
  )
  for (const ok of ['10.0.0.5', '192.168.1.9', '169.254.1.1', '100.100.1.1', '::1', 'fd12:3456::1', 'fe80::1'])
    assert.equal(proxyListening(['--bind', ok]).bind, ok)
  for (const bad of ['0.0.0.0', '::', '8.8.8.8', '172.32.0.1', '203.0.113.5', 'localhost', 'host.docker.internal', ''])
    assert.throws(() => proxyListening(['--bind', bad]), /--bind/, bad)
  assert.throws(() => proxyListening(['--host-name', 'host.docker.internal']), /needs --bind/)
  assert.throws(() => proxyListening(['--bind', '10.0.0.5', '--host-name', 'Bad Name']), /--host-name/)
  assert.throws(() => proxyListening(['--bind']), /Usage/)
  assert.throws(() => proxyListening(['70000']), /Usage/)
  assert.throws(() => proxyListening(['1', '2']), /Usage/)
  assert.throws(() => proxyListening(['--other']), /Usage/)
})

test('a caller may address the proxy only by the names it was given', async (t) => {
  let port = 0
  serveProxy(
    'http://127.0.0.1:1',
    { port: 0, bind: '127.0.0.1', names: ['host.docker.internal'] },
    'opx_example',
    (bound) => {
      port = bound
      return () => {}
    },
    async () => {
      throw new Error('no grant')
    },
  )
  while (!port) await new Promise((r) => setTimeout(r, 20))
  t.after(() => process.emit('SIGTERM'))
  const ask = (host: string, authorization?: string) =>
    new Promise<number>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, path: '/v1/models', method: 'GET', headers: { host, ...(authorization ? { authorization } : {}) } },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        },
      )
      req.on('error', reject).end()
    })
  assert.equal(await ask('host.docker.internal:' + port), 401, 'a given name reaches the key check')
  assert.equal(await ask('127.0.0.1:' + port), 401)
  assert.equal(await ask('evil.example:' + port), 403, 'another name is turned away before the key is read')
  assert.equal(await ask('host.docker.internal:' + (port + 1)), 403)
})

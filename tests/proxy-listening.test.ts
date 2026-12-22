import test from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { proxyListening, publishProxyKey, serveProxy } from '../packages/cli/proxy.ts'

test('the proxy listens on loopback unless told one private address, and never on every address', () => {
  assert.deepEqual(proxyListening([]), { port: 0, bind: '127.0.0.1', names: [] })
  assert.deepEqual(proxyListening(['4180']), { port: 4180, bind: '127.0.0.1', names: [] })
  assert.deepEqual(
    proxyListening(['4180', '--bind', '172.17.0.1', '--host-name', 'host.docker.internal']),
    { port: 4180, bind: '172.17.0.1', names: ['host.docker.internal'] },
  )
  for (const ok of ['10.0.0.5', '192.168.1.9', '169.254.1.1', '100.100.1.1', '::1', 'fd12:3456::1'])
    assert.equal(proxyListening(['--bind', ok]).bind, ok)
  for (const bad of ['0.0.0.0', '::', 'fe80::1', 'fe80::1%en0', 'fd12::1%eth0', '8.8.8.8', '172.32.0.1', '203.0.113.5', 'localhost', 'host.docker.internal', ''])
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

test('an address is kept in the spelling a URL client sends, so the advertised URL works', () => {
  for (const typed of ['FD12:3456:0:0:0:0:0:1', 'fd12:3456::0001', 'Fd12:3456::1']) {
    const { bind } = proxyListening(['--bind', typed])
    assert.equal(bind, 'fd12:3456::1', typed)
    assert.equal(new URL('http://[' + typed + ']:4180/v1').host, '[' + bind + ']:4180')
  }
})

test('two proxies on one port at different addresses keep different key files, and a live holder keeps a shared one', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-proxy-keys-'))
  const withdrawals: (() => void)[] = []
  t.after(() => {
    withdrawals.forEach((w) => w())
    rmSync(dir, { recursive: true, force: true })
  })
  const quiet = console.error
  console.error = () => {}
  t.after(() => (console.error = quiet))
  const base = { dir, named: 'abc', bound: 4180 }
  const a = publishProxyKey({ ...base, listening: { port: 4180, bind: '127.0.0.1', names: [] }, key: 'opx_a' })
  const b = publishProxyKey({ ...base, listening: { port: 4180, bind: '172.17.0.1', names: [] }, key: 'opx_b' })
  withdrawals.push(a, b)
  assert.equal(readFileSync(join(dir, 'proxy-abc-4180.key'), 'utf8'), 'opx_a\n', 'the loopback file keeps its earlier name')
  b()
  assert.equal(readFileSync(join(dir, 'proxy-abc-4180.key'), 'utf8'), 'opx_a\n', 'stopping one leaves the other\'s key')

  const shared = join(dir, 'shared.key')
  const first = publishProxyKey({ ...base, listening: { port: 0, bind: '127.0.0.1', names: [] }, key: 'opx_one', explicit: shared, pid: process.pid })
  withdrawals.push(first)
  // The holder is this live process; another proxy (a different pid) is refused and the file is untouched.
  assert.throws(
    () => publishProxyKey({ ...base, listening: { port: 0, bind: '127.0.0.1', names: [] }, key: 'opx_two', explicit: shared, pid: process.pid + 1 }),
    /holds/,
  )
  assert.equal(readFileSync(shared, 'utf8'), 'opx_one\n')
  first()
  assert.ok(!existsSync(shared) && !existsSync(shared + '.pid'))
  // A holder file naming a process that is gone is stale and replaced.
  writeFileSync(shared + '.pid', '999999\n')
  const again = publishProxyKey({ ...base, listening: { port: 0, bind: '127.0.0.1', names: [] }, key: 'opx_three', explicit: shared })
  withdrawals.push(again)
  assert.equal(readFileSync(shared, 'utf8'), 'opx_three\n')
})

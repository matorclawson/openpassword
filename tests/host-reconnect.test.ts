import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'

// A computer the server says was removed sets its old identity aside and asks to be connected again; one the server
// still knows is left alone. The server here is a stand-in that answers as the real one does.
test('host reconnect sets aside a removed computer’s identity and asks again, and leaves a connected one', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'op-reconnect-'))
  process.env.OPENPASSWORD_HOST_HOME = home
  const { reconnect } = await import('../packages/cli/host.ts')
  let removed = true
  const asked: string[] = []
  const server = createServer((req, res) => {
    asked.push(req.method + ' ' + req.url + (req.url === '/v1/hosts/enrollments' && req.headers['openpassword-host'] ? ' signed' : ''))
    res.setHeader('content-type', 'application/json')
    res.setHeader('openpassword-protocol-version', '1')
    if (req.url === '/v1/hosts/self') {
      if (!req.headers['openpassword-host']) return void res.writeHead(403).end('{}')
      return removed
        ? void res.writeHead(403).end(JSON.stringify({ detail: 'This computer was removed', public: true, code: 'host_removed' }))
        : void res.writeHead(200).end(JSON.stringify({ host_id: 'h' }))
    }
    if (req.url === '/v1/hosts/enrollments') {
      return void res.writeHead(403).end(JSON.stringify({ detail: 'stop here', public: true }))
    }
    res.writeHead(404).end('{}')
  })
  server.listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  t.after(() => {
    server.close()
    rmSync(home, { recursive: true, force: true })
  })
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const identity = join(home, createHash('sha256').update(origin).digest('hex') + '.json')
  const key = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  writeFileSync(identity, JSON.stringify({ id: '00000000-0000-4000-8000-000000000000', origin, key }), { mode: 0o600 })

  await assert.rejects(reconnect(origin, 'Test computer'), /stop here|403/)
  const files = readdirSync(home)
  assert.ok(files.some((f) => f.includes('.removed-')), files.join())
  assert.ok(!files.includes(identity.split('/').pop()!))
  // The new request is signed with the old key, which is how the workspace it was removed from finds it.
  assert.ok(asked.includes('POST /v1/hosts/enrollments signed'), asked.join())

  // Still connected: nothing moves and no new request is made.
  removed = false
  writeFileSync(identity, JSON.stringify({ id: '00000000-0000-4000-8000-000000000000', origin, key }), { mode: 0o600 })
  asked.length = 0
  await reconnect(origin, 'Test computer')
  assert.ok(readdirSync(home).includes(identity.split('/').pop()!))
  assert.deepEqual(asked, ['GET /v1/hosts/self'])
})

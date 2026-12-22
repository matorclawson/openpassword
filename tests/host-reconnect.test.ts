import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'

// A computer the server says was removed sets its old identity aside and asks to be connected again; one the server
// still knows is left alone. The server here is a stand-in that answers as the real one does.
test('host reconnect sets aside a removed computer’s identity and asks again, and leaves a connected one', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'op-reconnect-'))
  process.env.OPENPASSWORD_HOST_HOME = home
  const { reconnect, keyFingerprint } = await import('../packages/cli/host.ts')
  let removed = true,
    approve = false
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
      if (!approve) return void res.writeHead(403).end(JSON.stringify({ detail: 'stop here', public: true }))
      let text = ''
      req.on('data', (c) => (text += c))
      return void req.on('end', () => {
        const key = (JSON.parse(text) as { key: string }).key
        res.writeHead(200).end(
          JSON.stringify({
            request_id: '11111111-1111-4111-8111-111111111111',
            code: 'ABCD-EFGH',
            key_fingerprint: keyFingerprint(key),
            approve_url: 'https://vault.example/computers/approve/x#y',
            poll_token: 'p'.repeat(43),
            expires_at: new Date(Date.now() + 600000).toISOString(),
            interval_seconds: 0,
          }),
        )
      })
    }
    if (req.url?.endsWith('/status'))
      return void res.writeHead(200).end(JSON.stringify({ state: 'approved', host_id: '22222222-2222-4222-8222-222222222222' }))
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

  // A failed attempt leaves the old identity where it was, so running it again still asks as the removed computer.
  const mine = identity.split('/').pop()!
  for (const attempt of [1, 2]) {
    await assert.rejects(reconnect(origin, 'Test computer'), /stop here|403/, 'attempt ' + attempt)
    const files = readdirSync(home)
    assert.ok(files.includes(mine) && !files.some((f) => f.includes('.removed-')), files.join())
  }
  // The new request is signed with the old key, which is how the workspace it was removed from finds it.
  assert.equal(asked.filter((a) => a === 'POST /v1/hosts/enrollments signed').length, 2, asked.join())

  // Once the owner approves, the old identity is set aside and the new one takes its place.
  approve = true
  await reconnect(origin, 'Test computer', async () => {})
  const after = readdirSync(home)
  assert.ok(after.some((f) => f.includes('.removed-')), after.join())
  assert.equal(JSON.parse(readFileSync(identity, 'utf8')).id, '22222222-2222-4222-8222-222222222222')

  // A second command that was waiting on the same request finds the first one's identity in place and leaves it alone;
  // an identity it did not start from is never set aside.
  const { requestConnection } = await import('../packages/cli/host.ts')
  const sign = async () => ({})
  const before = readdirSync(home).filter((f) => f.includes('.removed-')).length
  await requestConnection(origin, 'Test computer', async () => {}, { sign, aside: identity + '.removed-late', oldId: '00000000-0000-4000-8000-000000000000' })
  assert.equal(readdirSync(home).filter((f) => f.includes('.removed-')).length, before)
  assert.equal(JSON.parse(readFileSync(identity, 'utf8')).id, '22222222-2222-4222-8222-222222222222')
  writeFileSync(identity, JSON.stringify({ id: '44444444-4444-4444-8444-444444444444', origin, key }), { mode: 0o600 })
  await assert.rejects(
    requestConnection(origin, 'Test computer', async () => {}, { sign, aside: identity + '.removed-other', oldId: '33333333-3333-4333-8333-333333333333' }),
    /changed while it waited/,
  )
  assert.equal(JSON.parse(readFileSync(identity, 'utf8')).id, '44444444-4444-4444-8444-444444444444')

  // Still connected: nothing moves and no new request is made.
  removed = false
  writeFileSync(identity, JSON.stringify({ id: '00000000-0000-4000-8000-000000000000', origin, key }), { mode: 0o600 })
  asked.length = 0
  await reconnect(origin, 'Test computer')
  assert.ok(readdirSync(home).includes(identity.split('/').pop()!))
  assert.deepEqual(asked, ['GET /v1/hosts/self'])
})

// Several commands wait on one approval and all finish at once. One installs the new identity and sets the old one aside;
// none of the others may move the new identity aside, fail, or leave a second copy of the old one.
test('overlapping completions of one approved reconnect leave one new identity and one old one set aside', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'op-race-'))
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.setHeader('openpassword-protocol-version', '1')
    res.writeHead(200).end(JSON.stringify({ state: 'approved', host_id: '55555555-5555-4555-8555-555555555555' }))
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
  const old = '00000000-0000-4000-8000-000000000000'
  writeFileSync(identity, JSON.stringify({ id: old, origin, key }), { mode: 0o600 })
  writeFileSync(
    identity + '.pending',
    JSON.stringify({
      origin,
      key,
      request_id: '11111111-1111-4111-8111-111111111111',
      poll_token: 'p'.repeat(43),
      expires_at: new Date(Date.now() + 600000).toISOString(),
      code: 'ABCD-EFGH',
      approve_url: 'https://vault.example/computers/approve/x#y',
    }),
    { mode: 0o600 },
  )
  const script =
    "import { requestConnection } from './packages/cli/host.ts';" +
    "console.log = () => {}; console.error = () => {};" +
    "const [origin, aside, oldId, start] = process.argv.slice(1);" +
    // All of them read the pending request before any completes: wait for a common start time.
    "while (Date.now() < Number(start)) await new Promise((r) => setTimeout(r, 5));" +
    "try { await requestConnection(origin, 'x', async () => {}, { sign: async () => ({}), aside, oldId }); process.exit(0) }" +
    "catch (e) { process.stderr.write(String(e.message)); process.exit(3) }"
  const begin = Date.now() + 4000
  const run = (n: number) =>
    new Promise<{ code: number | null; err: string }>((resolve) => {
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, origin, identity + '.removed-' + n, old, String(begin)], {
        cwd: process.cwd(),
        env: { ...process.env, OPENPASSWORD_HOST_HOME: home },
      })
      let err = ''
      child.stderr.on('data', (c) => (err += c))
      child.on('close', (code) => resolve({ code, err }))
    })
  const results = await Promise.all([1, 2, 3, 4, 5, 6].map(run))
  assert.deepEqual(results.map((r) => r.code), [0, 0, 0, 0, 0, 0], JSON.stringify(results))
  assert.equal(JSON.parse(readFileSync(identity, 'utf8')).id, '55555555-5555-4555-8555-555555555555')
  const files = readdirSync(home)
  assert.equal(files.filter((f) => f.includes('.removed-')).length, 1, files.join())
  assert.ok(!files.includes(identity.split('/').pop()! + '.pending'))
})

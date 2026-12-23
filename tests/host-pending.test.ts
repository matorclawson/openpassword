import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'

// A waiter that is slow to notice an approval must not discard a newer request another command has since written.
test('a stale waiter removes only its own pending request', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'op-stale-'))
  process.env.OPENPASSWORD_HOST_HOME = home
  const { requestConnection } = await import('../packages/cli/host.ts')
  const answers: Record<string, unknown>[] = []
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.setHeader('openpassword-protocol-version', '1')
    res.writeHead(200).end(JSON.stringify(answers.shift() ?? { state: 'waiting' }))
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
  const pendingFile = identity + '.pending'
  const request = (id: string) =>
    JSON.stringify({
      origin,
      key,
      request_id: id,
      poll_token: 'p'.repeat(43),
      expires_at: new Date(Date.now() + 600000).toISOString(),
      code: 'ABCD-EFGH',
      approve_url: 'https://vault.example/computers/approve/x#y',
    })
  const first = '11111111-1111-4111-8111-111111111111',
    newer = '22222222-2222-4222-8222-222222222222',
    host = '55555555-5555-4555-8555-555555555555'
  writeFileSync(pendingFile, request(first), { mode: 0o600 })
  // The first poll says waiting; while it waits, the identity this approval made is installed, the host is removed and
  // asks again (a newer pending request), and then the old request's approval arrives.
  answers.push({ state: 'waiting' }, { state: 'approved', host_id: host })
  let waited = 0
  await requestConnection(origin, 'x', async () => {
    if (waited++ === 0) {
      writeFileSync(identity, JSON.stringify({ id: host, origin, key }), { mode: 0o600 })
      writeFileSync(pendingFile, request(newer), { mode: 0o600 })
    }
  })
  assert.equal(JSON.parse(readFileSync(pendingFile, 'utf8')).request_id, newer, 'the newer request is untouched')

  // Denied or lapsed: only this run's own request is removed, and its own is.
  for (const state of ['denied', 'expired']) {
    writeFileSync(pendingFile, request(first), { mode: 0o600 })
    answers.push({ state })
    rmSync(identity, { force: true })
    await assert.rejects(requestConnection(origin, 'x', async () => {}), /refused|in time/)
    assert.equal(existsSync(pendingFile), false, state + ': its own request is removed')
    writeFileSync(pendingFile, request(first), { mode: 0o600 })
    answers.push({ state: 'waiting' }, { state })
    await assert.rejects(
      requestConnection(origin, 'x', async () => writeFileSync(pendingFile, request(newer), { mode: 0o600 })),
      /refused|in time/,
    )
    assert.equal(JSON.parse(readFileSync(pendingFile, 'utf8')).request_id, newer, state + ': a newer request is not removed')
    rmSync(pendingFile)
  }
})

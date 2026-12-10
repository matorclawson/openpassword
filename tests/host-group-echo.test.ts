// The state directory is read when the module loads, so it is set to a temporary one first: this test never touches a real
// computer's identity.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'

const state = mkdtempSync(join(tmpdir(), 'op-echo-'))
process.env.OPENPASSWORD_HOST_HOME = state
const { enroll, requestConnection } = await import('../packages/cli/host.ts')

// A broker that says what the test tells it to say, and keeps what it was sent.
async function fakeBroker(t: { after: (fn: () => unknown) => void }, answers: Record<string, object | ((body: any) => object)>) {
  const seen: Record<string, any> = {}
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      seen[req.url!] = body
      const a = answers[req.url!]
      res.setHeader('content-type', 'application/json')
      res.setHeader('openpassword-protocol-version', '1')
      res.end(JSON.stringify(typeof a === 'function' ? a(body) : (a ?? {})))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  return { origin: 'http://127.0.0.1:' + (server.address() as { port: number }).port, seen }
}
const ticket = '11111111-1111-4111-8111-111111111111.' + 'a'.repeat(43)
const wipe = () => {
  for (const f of readdirSync(state)) rmSync(join(state, f), { force: true })
}

test('a computer connecting with a code declares group access, and stops if the broker does not say it back', async (t) => {
  t.after(() => rmSync(state, { recursive: true, force: true }))
  const ok = await fakeBroker(t, { '/v1/hosts/enroll': (b) => ({ id: ticket.slice(0, 36), group_access: b.group_access === true }) })
  await enroll(ok.origin, ticket, true)
  assert.equal(ok.seen['/v1/hosts/enroll'].group_access, true)
  assert.equal(JSON.parse(readFileSync(join(state, readdirSync(state)[0]), 'utf8')).group_access, true)
  wipe()
  // An older broker ignores what it does not know: the owner would never be told.
  const old = await fakeBroker(t, { '/v1/hosts/enroll': { id: ticket.slice(0, 36) } })
  await assert.rejects(enroll(old.origin, ticket, true), /did not record that this computer may serve a group/)
  wipe()
  // Not asking for group access sends nothing about it.
  const plain = await fakeBroker(t, { '/v1/hosts/enroll': { id: ticket.slice(0, 36) } })
  await enroll(plain.origin, ticket, false)
  assert.equal('group_access' in plain.seen['/v1/hosts/enroll'], false)
  wipe()
})

test('a computer asking to connect declares group access, and stops before the owner is asked if the broker does not say it back', async (t) => {
  const { keyFingerprint } = await import('../packages/cli/host.ts')
  // What the real broker answers: the fingerprint is of the key it was sent, which the client checks.
  const asked = (group: boolean | undefined) => (b: { key: string }) => ({
    request_id: 'r1',
    code: 'ABCD-EFGH',
    approve_url: 'http://x/computers/approve/r1#l',
    poll_token: 'p'.repeat(43),
    expires_at: new Date(Date.now() + 600000).toISOString(),
    interval_seconds: 1,
    ...(group === undefined ? {} : { group_access: group }),
    key_fingerprint: keyFingerprint(b.key),
  })
  const old = await fakeBroker(t, { '/v1/hosts/enrollments': asked(undefined) })
  await assert.rejects(requestConnection(old.origin, 'box', undefined, true), /did not record that this computer may serve a group/)
  assert.equal(readdirSync(state).length, 0, 'nothing is kept when the broker did not record the flag')
  const good = await fakeBroker(t, {
    '/v1/hosts/enrollments': (b) => asked(b.group_access === true)(b),
    '/v1/hosts/enrollments/r1/status': (_b) => ({ state: 'approved', host_id: '22222222-2222-4222-8222-222222222222' }),
  })
  await requestConnection(good.origin, 'box', async () => {}, true)
  assert.equal(good.seen['/v1/hosts/enrollments'].group_access, true)
  const identity = JSON.parse(readFileSync(join(state, readdirSync(state).find((f) => f.endsWith('.json'))!), 'utf8'))
  assert.equal(identity.group_access, true)
})

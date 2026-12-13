import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import Fastify from 'fastify'
import { Refusal } from '../server/refusal.ts'
import { hosts } from '../server/hosts.ts'
import { sshBroker } from '../server/ssh-broker.ts'
import { keeperLoop, proofFor } from '../keeper/run.ts'
import { createPrivateKey } from 'node:crypto'
import { world } from './fixtures/keeper-host.ts'

// The running keeper against the real broker and the real host proof check, over a pretend host. Synthetic data only.
const origin = 'https://broker.test'
const keeperHost = '11111111-1111-4111-8111-111111111111'
const requesterHost = '22222222-2222-4222-8222-222222222222'
const grantId = '44444444-4444-4444-8444-444444444444'
const string = (value: string | Buffer) => {
  const bytes = Buffer.from(value),
    n = Buffer.alloc(4)
  n.writeUInt32BE(bytes.length)
  return Buffer.concat([n, bytes])
}
const sshKey = () => {
  const x = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x!
  return 'ssh-ed25519 ' + Buffer.concat([string('ssh-ed25519'), string(Buffer.from(x, 'base64url'))]).toString('base64')
}

async function fixture(t: TestContext) {
  const w = world()
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE grants(id TEXT PRIMARY KEY,tenant TEXT,active INTEGER,expires INTEGER);
    CREATE TABLE stops(tenant TEXT PRIMARY KEY,paused INTEGER);
    CREATE TABLE passkeys(id TEXT,profile TEXT,handle TEXT,pub BLOB,counter INTEGER,label TEXT);
    INSERT INTO passkeys VALUES('c','owner','h',x'00',0,'fixture');`)
  db.prepare("INSERT INTO grants VALUES(?,'t1',1,4102444800000)").run(grantId)
  const api = Fastify()
  api.setErrorHandler((err: Error & { statusCode?: number }, _r, reply) => {
    const status = err.name === 'ZodError' ? 422 : err.statusCode || 500
    reply.code(status).send({ detail: err.message, ...(err instanceof Refusal && err.code ? { code: err.code } : {}) })
  })
  const session = () => ({ tenant: 't1', role: 'owner' })
  const access = hosts(api, db, origin, session, () => {}, false)
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  db.prepare("INSERT INTO cli_hosts(id,tenant,label,expires,pub) VALUES(?,'t1','keeper',0,?)").run(
    keeperHost,
    String(publicKey.export({ format: 'jwk' }).x),
  )
  db.prepare("INSERT INTO cli_hosts(id,tenant,label,expires,pub) VALUES(?,'t1','agent',0,'pub')").run(requesterHost)
  db.prepare('INSERT INTO host_grants VALUES(?,?)').run(grantId, requesterHost)
  sshBroker(api, db, {
    now: () => w.state.clock,
    seal: (value, context) => JSON.stringify({ context, value }),
    open: (value) => JSON.parse(value).value,
    event: () => {},
    session,
    grant: () => ({ id: grantId, tenant: 't1' }),
    identity: access.identity,
  })
  await api.ready()
  t.after(() => api.close())
  const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
    const r = await api.inject({ method, url, headers: { 'content-type': 'application/json' }, ...(payload ? { payload } : {}) })
    return { status: r.statusCode, body: r.json() as any }
  }
  // fetch, answered by the broker in this process.
  const calls: { path: string; status: number }[] = []
  const fetcher = (async (url: string | URL, init: RequestInit) => {
    const u = new URL(String(url))
    assert.equal(u.origin, origin)
    const r = await api.inject({
      method: init.method as 'POST',
      url: u.pathname,
      headers: init.headers as Record<string, string>,
      payload: init.body as string,
    })
    calls.push({ path: u.pathname, status: r.statusCode })
    return new Response(r.body, { status: r.statusCode })
  }) as typeof fetch
  const target = (
    await call('POST', '/admin/ssh/targets', { name: 'build-1', keeper_host: keeperHost, sources: ['192.0.2.0/29'], grants: [grantId] })
  ).body
  const hostKey = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  const loop = keeperLoop(w.host, { origin, hostId: keeperHost, hostKey, listKey: target.snapshot_key, fetch: fetcher, log: () => {} })
  return { w, db, call, calls, target, loop, hostKey, fetcher }
}

test('a lease is made, used and removed through the running keeper, with each call signed by the host', async (t) => {
  const f = await fixture(t)
  await f.loop.turn()
  assert.deepEqual(
    f.calls.map((c) => [c.path, c.status]),
    [['/v1/ssh/keeper/poll', 200]],
  )
  const made = (
    await f.call('POST', '/v1/ssh/requests', {
      target_id: f.target.id,
      public_key: sshKey(),
      purpose: 'run the gate',
      idempotency_key: 'k'.repeat(16),
    })
  ).body
  assert.equal(made.state, 'requested')
  assert.equal((await f.call('POST', '/admin/ssh/requests/' + made.id, { decision: 'approve', shown_request_sha256: made.intent_sha256 })).status, 200)

  // The next turn reads the lease, makes its user behind a timer and a principal file, and reports it ready.
  await f.loop.turn()
  assert.equal(f.w.accounts.has(made.principal), true)
  assert.equal(f.w.principals.has(made.principal), true)
  assert.equal(f.w.timers().length, 1)
  assert.deepEqual(
    f.calls.slice(1).map((c) => [c.path, c.status]),
    [
      ['/v1/ssh/keeper/poll', 200],
      ['/v1/ssh/keeper/report', 200],
    ],
  )
  const issued = (await f.call('POST', '/v1/ssh/requests/' + made.id + ':issue', {})).body
  assert.equal(issued.state, 'issued')
  assert.match(issued.certificate, /^ssh-ed25519-cert-v01@openssh.com /)

  // The requester ends it: the next list no longer wants it, and the keeper removes it and reports every count zero.
  assert.equal((await f.call('POST', '/v1/ssh/requests/' + made.id + ':end', {})).status, 200)
  await f.loop.turn()
  assert.equal(f.w.accounts.has(made.principal), false)
  assert.equal(f.w.principals.has(made.principal), false)
  assert.equal(f.w.timers().length, 0)
  const row = f.db.prepare('SELECT state,cleanup_verified,counts FROM ssh_requests WHERE id=?').get(made.id) as any
  assert.equal(row.state, 'removed')
  assert.equal(row.cleanup_verified, 1)
  assert.deepEqual(JSON.parse(row.counts), { accounts: 0, processes: 0, files: 0, groups: 0, ids: 0 })
})

test('a call whose proof was made for another body, path or host key is refused', async (t) => {
  const f = await fixture(t)
  const key = createPrivateKey(f.hostKey)
  const send = (proof: string, body: string, path = '/v1/ssh/keeper/poll') =>
    f.fetcher(origin + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'OpenPassword-Protocol-Version': '1', 'OpenPassword-Host': proof },
      body,
    })
  assert.equal((await send(proofFor(origin, '11111111-1111-4111-8111-111111111111', key, '/v1/ssh/keeper/poll', '{"seen":0}'), '{"seen":0}')).status, 200)
  assert.equal((await send(proofFor(origin, '11111111-1111-4111-8111-111111111111', key, '/v1/ssh/keeper/poll', '{"seen":1}'), '{"seen":0}')).status, 403)
  assert.equal(
    (await send(proofFor(origin, '11111111-1111-4111-8111-111111111111', key, '/v1/ssh/keeper/report', '{}'), '{}')).status,
    403,
  )
  const other = generateKeyPairSync('ed25519').privateKey
  assert.equal((await send(proofFor(origin, '11111111-1111-4111-8111-111111111111', other, '/v1/ssh/keeper/poll', '{}'), '{}')).status, 403)
})

test('a broker that cannot be reached does not stop the keeper ending what is due', async (t) => {
  const f = await fixture(t)
  await f.loop.turn()
  const made = (
    await f.call('POST', '/v1/ssh/requests', {
      target_id: f.target.id,
      public_key: sshKey(),
      purpose: 'run the gate',
      idempotency_key: 'j'.repeat(16),
      lease_seconds: 300,
      login_seconds: 60,
    })
  ).body
  await f.call('POST', '/admin/ssh/requests/' + made.id, { decision: 'approve', shown_request_sha256: made.intent_sha256 })
  await f.loop.turn()
  assert.equal(f.w.accounts.has(made.principal), true)
  // The broker goes away; the lease's end passes; the keeper's own turn removes the user.
  const lines: string[] = []
  const offline = keeperLoop(f.w.host, {
    origin,
    hostId: keeperHost,
    hostKey: f.hostKey,
    listKey: f.target.snapshot_key,
    fetch: (async () => {
      throw Error('connection refused')
    }) as unknown as typeof fetch,
    log: (l) => void lines.push(l),
  })
  f.w.advanceTo(f.w.seconds() + 301)
  await offline.turn()
  assert.equal(f.w.accounts.has(made.principal), false)
  assert.ok(lines.some((l) => l.includes('connection refused')))
})

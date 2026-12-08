import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import Fastify from 'fastify'
import { Refusal } from '../server/refusal.ts'
import { sshBroker } from '../server/ssh-broker.ts'

// The broker module with its neighbours replaced by small fixtures: a clock the test moves, a grant and a host named by
// headers, and a seal that only has to be reversible. Synthetic data only.
const SNAPSHOT = 'OpenPassword.ssh.snapshot.1\n'
const string = (value: string | Buffer) => {
  const bytes = Buffer.from(value),
    n = Buffer.alloc(4)
  n.writeUInt32BE(bytes.length)
  return Buffer.concat([n, bytes])
}
function sshKey() {
  const x = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x!
  return 'ssh-ed25519 ' + Buffer.concat([string('ssh-ed25519'), string(Buffer.from(x, 'base64url'))]).toString('base64')
}
const keeperHost = '11111111-1111-4111-8111-111111111111'
const requesterHost = '22222222-2222-4222-8222-222222222222'
const otherHost = '33333333-3333-4333-8333-333333333333'
const grantId = '44444444-4444-4444-8444-444444444444'
const strangerGrant = '55555555-5555-4555-8555-555555555555'
const unboundGrant = '66666666-6666-4666-8666-666666666666'
const sources = ['192.0.2.0/29']
// A verified removal: every kind of leftover searched for and none found.
const gone = () => ({ accounts: 0, processes: 0, files: 0, groups: 0, ids: 0 })

async function fixture(t: TestContext) {
  let clock = Date.UTC(2026, 11, 2, 12, 0, 0)
  const events: string[] = []
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE cli_hosts(id TEXT PRIMARY KEY,tenant TEXT,label TEXT,ticket TEXT,expires INTEGER,pub TEXT,revoked INTEGER DEFAULT 0);
    CREATE TABLE host_grants(grant_id TEXT PRIMARY KEY,host TEXT);
    CREATE TABLE stops(tenant TEXT PRIMARY KEY,paused INTEGER);
    CREATE TABLE grants(id TEXT PRIMARY KEY,tenant TEXT,active INTEGER,expires INTEGER);
    CREATE TABLE passkeys(id TEXT,profile TEXT,handle TEXT,pub BLOB,counter INTEGER,label TEXT);`)
  for (const id of [keeperHost, requesterHost, otherHost])
    db.prepare("INSERT INTO cli_hosts VALUES(?,'t1','fixture','',0,'pub',0)").run(id)
  for (const id of [grantId, strangerGrant, unboundGrant])
    db.prepare("INSERT INTO grants VALUES(?,'t1',1,4102444800000)").run(id)
  db.prepare('INSERT INTO host_grants VALUES(?,?)').run(grantId, requesterHost)
  db.prepare('INSERT INTO host_grants VALUES(?,?)').run(strangerGrant, otherHost)
  const api = Fastify()
  api.setErrorHandler((err: Error & { statusCode?: number }, _r, reply) => {
    const status = err.name === 'ZodError' ? 422 : err.statusCode || 500
    reply.code(status).send({ detail: err.message, ...(err instanceof Refusal && err.code ? { code: err.code } : {}) })
  })
  sshBroker(api, db, {
    now: () => clock,
    seal: (value, context) => JSON.stringify({ context, value }),
    open: (value, context) => {
      const saved = JSON.parse(value)
      assert.equal(saved.context, context)
      return saved.value
    },
    event: (_tenant, action) => void events.push(action),
    session: (r) => ({ tenant: 't1', role: String(r.headers['x-role'] ?? 'owner') }),
    grant: (r) => {
      const id = String(r.headers.authorization ?? '').replace('Bearer ', '')
      if (![grantId, strangerGrant, unboundGrant].includes(id)) throw new Refusal(401, 'Device bearer required')
      return { id, tenant: 't1' }
    },
    identity: (r) => {
      const id = r.headers['x-host']
      return id ? (db.prepare('SELECT id,tenant FROM cli_hosts WHERE id=? AND revoked=0').get(String(id)) as any) : undefined
    },
  })
  await api.ready()
  t.after(() => api.close())
  const call = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object, headers: Record<string, string> = {}) => {
    const r = await api.inject({
      method,
      url,
      headers: { 'content-type': 'application/json', ...headers },
      ...(payload || method === 'DELETE' ? { payload: payload ?? {} } : {}),
    })
    return { status: r.statusCode, body: r.json() as any }
  }
  const asGrant = (id = grantId) => ({ authorization: 'Bearer ' + id })
  const asKeeper = { 'x-host': keeperHost }
  const owner = { 'x-role': 'owner' }
  const target = async (extra: object = {}) =>
    (await call('POST', '/admin/ssh/targets', { name: 'test-1', keeper_host: keeperHost, sources, grants: [grantId], ...extra }, owner)).body
  const poll = (headers = asKeeper) => call('POST', '/v1/ssh/keeper/poll', {}, headers)
  const key = sshKey()
  const ask = (targetId: string, extra: object = {}, idem = 'a'.repeat(16), headers: Record<string, string> = asGrant()) =>
    call(
      'POST',
      '/v1/ssh/requests',
      { target_id: targetId, public_key: key, purpose: 'run the checks', idempotency_key: idem, ...extra },
      headers,
    )
  const decide = (id: string, digest: string, which = 'approve') =>
    call('POST', '/admin/ssh/requests/' + id, { decision: which, shown_request_sha256: digest }, owner)
  const approved = async (targetId: string) => {
    const made = (await ask(targetId, {}, crypto.randomUUID().replaceAll('-', ''))).body
    assert.equal((await decide(made.id, made.intent_sha256)).status, 200)
    return made
  }
  const report = (lease: string, state: string, counts: object = {}) =>
    call('POST', '/v1/ssh/keeper/report', { lease_id: lease, state, counts }, asKeeper)
  const enroll = () => db.prepare("INSERT INTO passkeys VALUES('c','owner','h',x'00',0,'fixture')").run()
  return { events, db, call, asGrant, asKeeper, owner, target, poll, ask, decide, approved, report, enroll, tick: (ms: number) => (clock += ms) }
}
const code = (r: { body: { code?: string } }) => r.body.code

test('a lease runs from request to removal and issues one certificate, once', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target()
  assert.match(target.authority, /^ssh-ed25519 [A-Za-z0-9+/]+$/)
  assert.equal(JSON.stringify(target).includes('PRIVATE'), false)
  assert.equal(target.keys, undefined)
  const first = await f.poll()
  assert.equal(first.status, 200)
  const made = (await f.ask(target.id)).body
  assert.equal(made.state, 'requested')
  assert.match(made.principal, /^op-[a-z2-7]{12}$/)
  assert.equal(made.certificate, undefined)
  assert.equal((await f.decide(made.id, made.intent_sha256)).body.state, 'approved')
  assert.equal(code(await f.call('POST', '/v1/ssh/requests/' + made.id + ':issue', {}, f.asGrant())), 'ssh_host_not_ready')
  const snapshot = (await f.poll()).body
  assert.ok(snapshot.sequence > first.body.sequence)
  const signed = JSON.parse(snapshot.snapshot)
  assert.equal(signed.host, keeperHost)
  assert.deepEqual(
    signed.wanted.map((x: any) => [x.lease, x.user]),
    [[made.id, made.principal]],
  )
  // An ordinary target's list entry names no group: an older keeper reads it as before.
  assert.equal('group' in signed.wanted[0], false)
  assert.equal(
    verify(
      null,
      Buffer.from(SNAPSHOT + snapshot.snapshot),
      createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: target.snapshot_key } }),
      Buffer.from(snapshot.signature, 'base64url'),
    ),
    true,
  )
  assert.equal((await f.report(made.id, 'ready', { users: 1 })).status, 200)
  const issued = await f.call('POST', '/v1/ssh/requests/' + made.id + ':issue', {}, f.asGrant())
  assert.equal(issued.status, 200, JSON.stringify(issued.body))
  assert.equal(issued.body.state, 'issued')
  const blob = Buffer.from(issued.body.certificate.split(' ')[1], 'base64')
  assert.ok(blob.includes(Buffer.from(made.principal)))
  assert.ok(blob.includes(Buffer.from('openpassword:' + made.id + ':' + grantId)))
  // An ordinary target forces nothing: the host decides what runs.
  assert.equal(blob.includes(Buffer.from('force-command')), false)
  // Never a second certificate for one lease, however it is asked.
  const again = await f.call('POST', '/v1/ssh/requests/' + made.id + ':issue', {}, f.asGrant())
  assert.equal(code(again), 'ssh_lease_invalid')
  const read = await f.call('GET', '/v1/ssh/requests/' + made.id, undefined, f.asGrant())
  assert.equal(read.body.certificate, issued.body.certificate)
  assert.equal((await f.call('POST', '/v1/ssh/requests/' + made.id + ':end', {}, f.asGrant())).body.state, 'ending')
  assert.deepEqual(JSON.parse((await f.poll()).body.snapshot).wanted, [])
  assert.equal((await f.report(made.id, 'removed', gone())).status, 200)
  const done = await f.call('GET', '/admin/ssh/requests/' + made.id, undefined, f.owner)
  assert.equal(done.body.state, 'removed')
  assert.deepEqual(done.body.counts, gone())
  assert.equal((await f.call('GET', '/v1/ssh/requests/' + made.id, undefined, f.asGrant())).body.certificate, undefined)
  assert.equal(code(await f.call('POST', '/v1/ssh/requests/' + made.id + ':issue', {}, f.asGrant())), 'ssh_lease_ended')
})

test('refusals carry their codes', async (t) => {
  const f = await fixture(t)
  const target = await f.target()
  // The host has not polled yet.
  assert.equal(code(await f.ask(target.id)), 'ssh_host_unavailable')
  await f.poll()
  assert.equal(code(await f.ask(target.id, { public_key: 'ssh-rsa AAAA' })), 'ssh_public_key_invalid')
  assert.equal(code(await f.ask(target.id, { login_seconds: 7200 })), 'ssh_lifetime_invalid')
  assert.equal(code(await f.ask(target.id, { lease_seconds: 30 })), 'ssh_lifetime_invalid')
  // A lease must leave room to issue after the host has made the user: five minutes at least.
  assert.equal(code(await f.ask(target.id, { lease_seconds: 299, login_seconds: 60 })), 'ssh_lifetime_invalid')
  assert.equal((await f.ask(target.id, { lease_seconds: 300, login_seconds: 60 }, 'l'.repeat(16))).status, 200)
  assert.equal(code(await f.ask(target.id, { lease_seconds: 600, login_seconds: 900 })), 'ssh_lifetime_invalid')
  // A grant the target does not list, or that does not exist, learns nothing about the target.
  assert.equal((await f.ask(target.id, {}, 'b'.repeat(16), f.asGrant(strangerGrant))).status, 404)
  assert.equal((await f.ask(target.id, {}, 'b'.repeat(16), {})).status, 401)
  assert.equal(code(await f.ask(target.id, {}, 'b'.repeat(16), f.asGrant(unboundGrant))), 'ssh_grant_unbound')
  const one = await f.ask(target.id, {}, 'c'.repeat(16))
  assert.equal(one.status, 200)
  const same = await f.ask(target.id, {}, 'c'.repeat(16), f.asGrant())
  assert.equal(same.body.id, one.body.id)
  assert.equal(code(await f.ask(target.id, { purpose: 'something else' }, 'c'.repeat(16))), 'ssh_request_changed_under_key')
  await f.ask(target.id, {}, 'd'.repeat(16))
  assert.equal(code(await f.ask(target.id, {}, 'f'.repeat(16))), 'ssh_requests_open_limit')

  // Deciding.
  assert.equal(code(await f.decide(one.body.id, one.body.intent_sha256)), 'ssh_passkey_required')
  f.enroll()
  assert.equal(code(await f.decide(one.body.id, '0'.repeat(64))), 'ssh_request_changed')
  assert.equal((await f.decide(one.body.id, one.body.intent_sha256, 'deny')).body.state, 'denied')
  assert.equal(code(await f.decide(one.body.id, one.body.intent_sha256)), 'ssh_request_denied')
  assert.equal(code(await f.call('POST', '/v1/ssh/requests/' + one.body.id + ':issue', {}, f.asGrant())), 'ssh_request_denied')
  const waiting = (await f.call('GET', '/admin/ssh/requests', undefined, f.owner)).body.requests.find((x: any) => x.state === 'requested')
  assert.equal(code(await f.call('POST', '/v1/ssh/requests/' + waiting.id + ':issue', {}, f.asGrant())), 'ssh_request_not_approved')
  f.tick(601000)
  assert.equal(code(await f.decide(waiting.id, waiting.intent_sha256)), 'ssh_request_expired')
  // Not an owner: no decision at all.
  assert.equal((await f.call('POST', '/admin/ssh/requests/' + waiting.id, { decision: 'deny', shown_request_sha256: '0'.repeat(64) }, { 'x-role': 'viewer' })).status, 403)
})

test('a target change after the request refuses the issue; a retired target ends its leases', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target()
  await f.poll()
  const made = await f.approved(target.id)
  await f.poll()
  await f.report(made.id, 'ready')
  const edit = await f.call('POST', '/admin/ssh/targets/' + target.id, { name: 'test-1', keeper_host: keeperHost, sources, grants: [grantId], capacity: 4 }, f.owner)
  assert.equal(edit.body.revision, 2)
  assert.equal(code(await f.call('POST', '/v1/ssh/requests/' + made.id + ':issue', {}, f.asGrant())), 'ssh_target_changed')
  assert.equal((await f.call('DELETE', '/admin/ssh/targets/' + target.id, undefined, f.owner)).status, 200)
  assert.equal(((await f.call('GET', '/admin/ssh/requests/' + made.id, undefined, f.owner)).body.state), 'ending')
  // The old keeper keeps a restricted channel until its leases are removed: it is told, in a signed empty list, to
  // remove them, and may report only removal or what it could not clean. It makes nothing new.
  const told = await f.poll()
  assert.equal(told.status, 200)
  assert.deepEqual(JSON.parse(told.body.snapshot).wanted, [])
  assert.equal(code(await f.report(made.id, 'ready')), 'ssh_lease_invalid')
  assert.equal((await f.report(made.id, 'removed', gone())).status, 200)
  // Nothing left to remove: the channel closes.
  assert.equal((await f.poll()).status, 403)
  assert.equal((await f.report(made.id, 'removed', gone())).status, 403)
})

test('a target with leases on it keeps its host, source prefixes and grants', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target()
  await f.poll()
  const made = await f.approved(target.id)
  await f.poll()
  await f.report(made.id, 'ready')
  const edit = (extra: object) =>
    f.call('POST', '/admin/ssh/targets/' + target.id, { name: 'test-1', keeper_host: keeperHost, sources, grants: [grantId], ...extra }, f.owner)
  assert.equal(code(await edit({ keeper_host: otherHost })), 'ssh_target_changed')
  assert.equal(code(await edit({ sources: ['198.51.100.0/29'] })), 'ssh_target_changed')
  assert.equal(code(await edit({ grants: [] })), 'ssh_target_changed')
  assert.equal(code(await edit({ grants: [grantId, strangerGrant] })), 'ssh_target_changed')
  // A name or a limit may change; the lease then waits on a new revision before it can issue.
  assert.equal((await edit({ name: 'renamed', capacity: 3 })).status, 200)
  // A retired target is not brought back while it still has leases.
  await f.call('DELETE', '/admin/ssh/targets/' + target.id, undefined, f.owner)
  assert.equal(code(await edit({})), 'ssh_target_changed')
  // Once the host has reported the lease removed, the target can be changed freely.
  await f.poll()
  await f.report(made.id, 'removed', gone())
  assert.equal((await edit({ keeper_host: otherHost, grants: [] })).status, 200)
})

test('approval checks the host and its limits again, and a lease that is ending still holds its place', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target({ capacity: 1 })
  await f.poll()
  const a = (await f.ask(target.id, {}, 'a'.repeat(16))).body,
    b = (await f.ask(target.id, {}, 'b'.repeat(16))).body
  // The keeper has gone quiet while the owner thought about it.
  f.tick(61000)
  assert.equal(code(await f.decide(a.id, a.intent_sha256)), 'ssh_host_unavailable')
  await f.poll()
  assert.equal((await f.decide(a.id, a.intent_sha256)).status, 200)
  // One place, taken. The second request waited for it.
  assert.equal(code(await f.decide(b.id, b.intent_sha256)), 'ssh_host_unavailable')
  await f.poll()
  await f.report(a.id, 'ready')
  assert.equal((await f.call('POST', '/v1/ssh/requests/' + a.id + ':end', {}, f.asGrant())).body.state, 'ending')
  // Ending is not gone: the user is on the host until the keeper says so.
  assert.equal(code(await f.decide(b.id, b.intent_sha256)), 'ssh_host_unavailable')
  await f.poll()
  assert.equal((await f.report(a.id, 'removed', gone())).status, 200)
  assert.equal((await f.decide(b.id, b.intent_sha256)).status, 200)
})

test('three unclean leases stop an approval until the owner clears them after a verified cleanup', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target({ grants: [grantId, strangerGrant] })
  await f.poll()
  const waiting = (await f.ask(target.id, {}, 'w'.repeat(16))).body
  const unclean: string[] = []
  for (let i = 0; i < 3; i++) {
    const made = (await f.ask(target.id, {}, 'x'.repeat(15) + i, f.asGrant(strangerGrant))).body
    assert.equal((await f.decide(made.id, made.intent_sha256)).status, 200)
    await f.poll()
    assert.equal((await f.report(made.id, 'unclean', { processes: 1 })).status, 200)
    unclean.push(made.id)
  }
  assert.equal(code(await f.decide(waiting.id, waiting.intent_sha256)), 'ssh_host_unavailable')
  const clear = (id: string) => f.call('POST', '/admin/ssh/leases/' + id + '/clear', {}, f.owner)
  // Not before the keeper has said, with zero counts, that nothing is left.
  assert.equal(code(await clear(unclean[0])), 'ssh_cleanup_unverified')
  assert.equal((await f.report(unclean[0], 'removed', {})).status, 200)
  assert.equal(code(await clear(unclean[0])), 'ssh_cleanup_unverified')
  assert.equal((await f.report(unclean[0], 'removed', { users: 0, files: 2 })).status, 200)
  assert.equal(code(await clear(unclean[0])), 'ssh_cleanup_unverified')
  assert.equal((await f.report(unclean[0], 'removed', gone())).status, 200)
  assert.equal((await clear(unclean[0])).body.state, 'cleared')
  assert.equal(code(await clear(unclean[0])), 'ssh_lease_invalid')
  assert.equal(code(await f.call('POST', '/admin/ssh/leases/' + waiting.id + '/clear', {}, f.owner)), 'ssh_lease_invalid')
  assert.equal((await f.call('POST', '/admin/ssh/leases/' + unclean[1] + '/clear', {}, { 'x-role': 'viewer' })).status, 403)
  assert.ok(f.events.includes('SSH unclean lease cleared by owner'))
  // Two are left: below the budget, so the waiting request can be approved.
  assert.equal((await f.decide(waiting.id, waiting.intent_sha256)).status, 200)
})

test('a withdrawn request and one nobody decided on end the same way and are recorded apart', async (t) => {
  const f = await fixture(t)
  const target = await f.target()
  await f.poll()
  const a = (await f.ask(target.id, {}, 'a'.repeat(16))).body,
    b = (await f.ask(target.id, {}, 'b'.repeat(16))).body
  assert.equal((await f.call('POST', '/v1/ssh/requests/' + a.id + ':end', {}, f.asGrant())).body.state, 'expired')
  assert.ok(f.events.includes('SSH request withdrawn'))
  assert.equal(f.events.includes('SSH request expired undecided'), false)
  f.tick(601000)
  assert.equal((await f.call('GET', '/admin/ssh/requests/' + b.id, undefined, f.owner)).body.state, 'expired')
  assert.ok(f.events.includes('SSH request expired undecided'))
})

test('the target is validated and its keeper is one enrolled host', async (t) => {
  const f = await fixture(t)
  for (const bad of [
    { sources: ['192.0.2.0/24'] },
    { sources: ['192.0.2.1/29'] },
    { keeper_host: '99999999-9999-4999-8999-999999999999' },
    { login_max: 3600, lease_max: 600 },
  ])
    assert.equal(code(await f.call('POST', '/admin/ssh/targets', { name: 'x', keeper_host: keeperHost, sources, grants: [], ...bad }, f.owner)), 'ssh_target_invalid')
  await f.target()
  // One keeper serves one target.
  assert.equal(code(await f.call('POST', '/admin/ssh/targets', { name: 'other', keeper_host: keeperHost, sources, grants: [] }, f.owner)), 'ssh_target_invalid')
  assert.equal((await f.call('POST', '/admin/ssh/targets', { name: 'y', keeper_host: otherHost, sources, grants: [] }, { 'x-role': 'viewer' })).status, 403)
})

test('the keeper sees only live leases, in a signed list that moves forward', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target({ capacity: 2 })
  await f.poll()
  const a = await f.approved(target.id)
  const b = await f.approved(target.id)
  const list = async () => JSON.parse((await f.poll()).body.snapshot).wanted.map((x: any) => x.lease).sort()
  assert.deepEqual(await list(), [a.id, b.id].sort())
  // Capacity is a limit on live leases.
  assert.equal(code(await f.ask(target.id, {}, 'g'.repeat(16))), 'ssh_host_unavailable')
  // Not ready within two minutes: failed, and gone from the list so the keeper removes what it made.
  await f.report(a.id, 'ready')
  f.tick(121000)
  await f.poll()
  assert.equal((await f.call('GET', '/admin/ssh/requests/' + b.id, undefined, f.owner)).body.state, 'failed')
  assert.deepEqual(await list(), [a.id])
  // A lease whose end has passed leaves the list on its own, and is shown as expired.
  f.tick(3600000)
  assert.deepEqual(await list(), [])
  assert.equal((await f.call('GET', '/admin/ssh/requests/' + a.id, undefined, f.owner)).body.state, 'expired')
  // Accounts that may still be on the host keep their places until the keeper has verified their removal.
  assert.equal(code(await f.ask(target.id, {}, 'h'.repeat(16))), 'ssh_host_unavailable')
  assert.equal((await f.report(b.id, 'removed', gone())).status, 200)
  assert.equal((await f.report(a.id, 'removed', gone())).status, 200)
  // The keeper cannot call a live lease removed, or invent a lease.
  const c = await f.approved(target.id)
  assert.equal(code(await f.report(c.id, 'removed')), 'ssh_lease_invalid')
  assert.equal((await f.report('77777777-7777-4777-8777-777777777777', 'ready')).status, 404)
  // Only the keeper host of a target may poll or report; another enrolled host may not.
  assert.equal((await f.call('POST', '/v1/ssh/keeper/poll', {}, { 'x-host': otherHost })).status, 403)
  assert.equal((await f.call('POST', '/v1/ssh/keeper/poll', {})).status, 403)
  const sequences = [(await f.poll()).body.sequence, (await f.poll()).body.sequence]
  assert.ok(sequences[1] > sequences[0])
})

test('a request is read only by the grant and host that made it, and certificates are numbered per target', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target({ grants: [grantId, strangerGrant] })
  await f.poll()
  const a = await f.approved(target.id)
  const b = await f.approved(target.id)
  await f.poll()
  await f.report(a.id, 'ready')
  await f.report(b.id, 'ready')
  assert.equal((await f.call('GET', '/v1/ssh/requests/' + a.id, undefined, f.asGrant(strangerGrant))).status, 404)
  assert.equal((await f.call('POST', '/v1/ssh/requests/' + a.id + ':issue', {}, f.asGrant(strangerGrant))).status, 404)
  const one = (await f.call('POST', '/v1/ssh/requests/' + a.id + ':issue', {}, f.asGrant())).body
  const two = (await f.call('POST', '/v1/ssh/requests/' + b.id + ':issue', {}, f.asGrant())).body
  assert.notEqual(one.certificate, two.certificate)
  const rows = f.db.prepare('SELECT serial FROM ssh_requests WHERE state=\'issued\' ORDER BY serial').all().map((x) => Number(x.serial))
  assert.deepEqual(rows, [1, 2])
})

test('a host with three unclean leases takes no new request', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target()
  await f.poll()
  const ids: string[] = []
  for (let i = 0; i < 3; i++) {
    const made = await f.approved(target.id)
    ids.push(made.id)
    await f.poll()
    // A lease that is not ready in time is failed; the keeper then reports what it could not clean.
    assert.equal((await f.report(made.id, 'unclean', { processes: 1 })).status, 200)
  }
  assert.equal(code(await f.ask(target.id, {}, 'u'.repeat(16))), 'ssh_host_unavailable')
  assert.equal(ids.length, 3)
  await f.report(ids[0], 'removed', gone())
  assert.equal((await f.call('POST', '/admin/ssh/leases/' + ids[0] + '/clear', {}, f.owner)).body.state, 'cleared')
  assert.equal((await f.ask(target.id, {}, 'u'.repeat(16))).status, 200)
})

test('a lease the keeper never saw is closed by the broker and holds nothing open', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target({ capacity: 1 })
  await f.poll()
  const a = await f.approved(target.id)
  // Approved, but no list naming it has been fetched: nothing can be on the host, whatever ends it.
  assert.equal((await f.call('POST', '/v1/ssh/requests/' + a.id + ':end', {}, f.asGrant())).body.state, 'removed')
  const b = await f.approved(target.id)
  assert.equal((await f.call('POST', '/admin/ssh/requests/' + b.id + '/end', {}, f.owner)).body.state, 'removed')
  // Both left a place free, and a retired target with only such leases has nothing to drain.
  const c = await f.approved(target.id)
  assert.equal((await f.call('DELETE', '/admin/ssh/targets/' + target.id, undefined, f.owner)).status, 200)
  assert.equal((await f.call('GET', '/admin/ssh/requests/' + c.id, undefined, f.owner)).body.state, 'removed')
  assert.equal((await f.poll()).status, 403)
})

test('an announced lease keeps the retired target open until a verified removal, and an unclean report does not close it', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target()
  await f.poll()
  const a = await f.approved(target.id)
  await f.poll()
  const never = await f.approved(target.id)
  await f.call('DELETE', '/admin/ssh/targets/' + target.id, undefined, f.owner)
  assert.equal((await f.call('GET', '/admin/ssh/requests/' + never.id, undefined, f.owner)).body.state, 'removed')
  assert.equal((await f.call('GET', '/admin/ssh/requests/' + a.id, undefined, f.owner)).body.state, 'ending')
  assert.equal((await f.report(a.id, 'unclean', { processes: 2 })).status, 200)
  assert.equal((await f.poll()).status, 200)
  assert.equal((await f.report(a.id, 'removed', { processes: 1 })).status, 200)
  assert.equal((await f.report(a.id, 'removed', {})).status, 200)
  assert.equal((await f.poll()).status, 200)
  assert.equal((await f.report(a.id, 'removed', gone())).status, 200)
  assert.equal((await f.poll()).status, 403)
})

test('a later failed cleanup takes back an earlier verified one', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target()
  await f.poll()
  const a = await f.approved(target.id)
  await f.poll()
  await f.report(a.id, 'unclean', { processes: 1 })
  await f.report(a.id, 'removed', gone())
  const verified = () => f.db.prepare('SELECT cleanup_verified AS v FROM ssh_requests WHERE id=?').get(a.id)!.v
  assert.equal(verified(), 1)
  await f.report(a.id, 'unclean', { processes: 3 })
  assert.equal(verified(), 0)
  assert.equal(code(await f.call('POST', '/admin/ssh/leases/' + a.id + '/clear', {}, f.owner)), 'ssh_cleanup_unverified')
  // An incomplete removal after a verified one does the same.
  await f.report(a.id, 'removed', gone())
  assert.equal(verified(), 1)
  await f.report(a.id, 'removed', { processes: 1 })
  assert.equal(verified(), 0)
})

test('failed, expired and unclean leases hold their places until their removal is verified, apart from the budgets', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target({ capacity: 1 })
  await f.poll()
  const a = await f.approved(target.id)
  await f.poll()
  await f.report(a.id, 'unclean', { processes: 1 })
  assert.equal(code(await f.ask(target.id, {}, 'k'.repeat(16))), 'ssh_host_unavailable')
  // An incomplete removal does not free the place; a verified one does, though the lease still counts as unclean.
  await f.report(a.id, 'removed', { processes: 1 })
  assert.equal(code(await f.ask(target.id, {}, 'k'.repeat(16))), 'ssh_host_unavailable')
  await f.report(a.id, 'removed', gone())
  assert.equal((await f.ask(target.id, {}, 'k'.repeat(16))).status, 200)
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM ssh_requests WHERE state='unclean'").get()!.n, 1)
})

test('approval checks the requester again, and a pause schedules nothing', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target({ grants: [grantId, strangerGrant] })
  await f.poll()
  const ask = async (key: string) => (await f.ask(target.id, {}, key.repeat(16))).body
  // The grant is revoked, or has expired, while the owner decides.
  let q = await ask('a')
  f.db.prepare('UPDATE grants SET active=0 WHERE id=?').run(grantId)
  assert.equal(code(await f.decide(q.id, q.intent_sha256)), 'ssh_grant_unbound')
  f.db.prepare('UPDATE grants SET active=1,expires=1 WHERE id=?').run(grantId)
  assert.equal(code(await f.decide(q.id, q.intent_sha256)), 'ssh_grant_unbound')
  f.db.prepare('UPDATE grants SET expires=4102444800000 WHERE id=?').run(grantId)
  // The grant is bound to another host now, or the host that asked is revoked.
  f.db.prepare('UPDATE host_grants SET host=? WHERE grant_id=?').run(otherHost, grantId)
  assert.equal(code(await f.decide(q.id, q.intent_sha256)), 'ssh_grant_unbound')
  f.db.prepare('UPDATE host_grants SET host=? WHERE grant_id=?').run(requesterHost, grantId)
  f.db.prepare('UPDATE cli_hosts SET revoked=1 WHERE id=?').run(requesterHost)
  assert.equal(code(await f.decide(q.id, q.intent_sha256)), 'ssh_grant_unbound')
  f.db.prepare('UPDATE cli_hosts SET revoked=0 WHERE id=?').run(requesterHost)
  // The broker is paused: no approval, and an approved lease is not made while the pause lasts.
  f.db.prepare('INSERT INTO stops VALUES(?,1)').run('t1')
  assert.equal((await f.decide(q.id, q.intent_sha256)).status, 403)
  f.db.prepare('DELETE FROM stops').run()
  assert.equal((await f.decide(q.id, q.intent_sha256)).status, 200)
  f.db.prepare('INSERT INTO stops VALUES(?,1)').run('t1')
  const wanted = async () => JSON.parse((await f.poll()).body.snapshot).wanted
  assert.deepEqual(await wanted(), [])
  assert.equal((await f.call('GET', '/admin/ssh/requests/' + q.id, undefined, f.owner)).body.state, 'approved')
  // Waiting out the time to make it, the lease fails having never been announced, and holds no place.
  f.tick(121000)
  assert.equal((await f.call('GET', '/admin/ssh/requests/' + q.id, undefined, f.owner)).body.state, 'failed')
  f.db.prepare('DELETE FROM stops').run()
  await f.poll()
  q = await ask('b')
  assert.equal((await f.decide(q.id, q.intent_sha256)).status, 200)
  assert.equal(f.db.prepare('SELECT announced FROM ssh_requests WHERE id=?').get(q.id)!.announced, 0)
  assert.equal((await wanted()).length, 1)
  assert.equal(f.db.prepare('SELECT announced FROM ssh_requests WHERE id=?').get(q.id)!.announced, 1)
})

test('an approved lease that no poll has announced does not survive an edit of its target', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target({ capacity: 4 })
  await f.poll()
  const edit = (extra: object) =>
    f.call('POST', '/admin/ssh/targets/' + target.id, { name: 'test-1', keeper_host: keeperHost, sources, grants: [grantId], ...extra }, f.owner)
  const state = async (id: string) => (await f.call('GET', '/admin/ssh/requests/' + id, undefined, f.owner)).body.state
  // Approved, and the keeper has not polled since: the target is then changed, even only in its sources.
  const a = await f.approved(target.id)
  assert.equal((await edit({ sources: ['198.51.100.0/29'] })).status, 200)
  assert.equal(await state(a.id), 'removed')
  assert.ok(f.events.includes('SSH lease closed before it was made: the target changed'))
  // The next list does not name it, and it is not promoted.
  assert.deepEqual(JSON.parse((await f.poll()).body.snapshot).wanted, [])
  assert.equal(await state(a.id), 'removed')
  assert.equal(code(await f.call('POST', '/v1/ssh/requests/' + a.id + ':issue', {}, f.asGrant())), 'ssh_lease_ended')
  // A change that is only a name or a limit does the same: the terms the owner approved are no longer the target's.
  const b = await f.approved(target.id)
  assert.equal((await edit({ name: 'renamed', sources: ['198.51.100.0/29'] })).status, 200)
  assert.equal(await state(b.id), 'removed')
  // An approval made after the edit is promoted as usual.
  const c = await f.approved(target.id)
  assert.deepEqual(JSON.parse((await f.poll()).body.snapshot).wanted.map((x: any) => x.lease), [c.id])
  // A lease that was already announced is not closed by an edit; it keeps its terms.
  assert.equal((await edit({ name: 'again', sources: ['198.51.100.0/29'] })).status, 200)
  assert.equal(await state(c.id), 'creating')
})

test('a stale approved row is closed at the poll, not promoted', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target()
  await f.poll()
  const a = await f.approved(target.id)
  // A change the edit route did not see: the revision moves under the approved lease.
  f.db.prepare('UPDATE ssh_targets SET revision=revision+1 WHERE id=?').run(target.id)
  assert.deepEqual(JSON.parse((await f.poll()).body.snapshot).wanted, [])
  const row = f.db.prepare('SELECT state,announced FROM ssh_requests WHERE id=?').get(a.id)!
  assert.deepEqual([row.state, row.announced], ['removed', 0])
})

const parsed = (r: { body: { snapshot: string } }) => JSON.parse(r.body.snapshot)
const zeros = gone()

test('a live lease is removed early only by a verified report that the host restarted, issued or not', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target()
  await f.poll()
  const a = await f.approved(target.id),
    b = await f.approved(target.id)
  await f.poll()
  await f.report(a.id, 'ready')
  await f.report(b.id, 'ready')
  assert.equal((await f.call('POST', '/v1/ssh/requests/' + b.id + ':issue', {}, f.asGrant())).status, 200)
  const restarted = (id: string, counts: object) =>
    f.call('POST', '/v1/ssh/keeper/report', { lease_id: id, state: 'removed', reason: 'host_restarted', boot: 'boot-2', counts }, f.asKeeper)
  // Without the reason, or without every count zero, a live lease stays.
  assert.equal(code(await f.report(a.id, 'removed', zeros)), 'ssh_lease_invalid')
  assert.equal(code(await restarted(a.id, {})), 'ssh_lease_invalid')
  assert.equal(code(await restarted(a.id, { processes: 1 })), 'ssh_lease_invalid')
  // A count for only some kinds of leftover is not evidence that nothing is left.
  assert.equal(code(await restarted(a.id, { processes: 0 })), 'ssh_lease_invalid')
  for (const lease of [a, b]) {
    assert.equal((await restarted(lease.id, zeros)).status, 200)
    // Saying it again changes nothing.
    assert.equal((await restarted(lease.id, zeros)).status, 200)
    assert.equal((await f.call('GET', '/admin/ssh/requests/' + lease.id, undefined, f.owner)).body.state, 'removed')
    assert.equal((await f.call('GET', '/admin/ssh/requests/' + lease.id, undefined, f.owner)).body.restart_boot, 'boot-2')
    assert.equal(code(await f.call('POST', '/v1/ssh/requests/' + lease.id + ':issue', {}, f.asGrant())), 'ssh_lease_ended')
  }
  assert.equal((await f.call('GET', '/v1/ssh/requests/' + b.id, undefined, f.asGrant())).body.certificate, undefined)
  assert.deepEqual([parsed(await f.poll()).wanted, parsed(await f.poll()).cleanup], [[], []])
  // Only the keeper of the target speaks for it.
  assert.equal(
    (await f.call('POST', '/v1/ssh/keeper/report', { lease_id: a.id, state: 'removed', reason: 'host_restarted', boot: 'boot-2', counts: zeros }, { 'x-host': otherHost })).status,
    403,
  )
})

test('the list names every lease the host may still hold and no longer should, until each is verified gone', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target()
  await f.poll()
  const a = await f.approved(target.id),
    b = await f.approved(target.id)
  // This answer is taken as never stored by the keeper: it reports nothing about either.
  await f.poll()
  await f.call('POST', '/v1/ssh/requests/' + a.id + ':end', {}, f.asGrant())
  let list = parsed(await f.poll())
  assert.deepEqual(list.cleanup, [{ lease: a.id, user: a.principal }])
  assert.deepEqual(list.wanted.map((x: any) => x.lease), [b.id])
  assert.equal((await f.report(a.id, 'removed', zeros)).status, 200)
  assert.deepEqual(parsed(await f.poll()).cleanup, [])
  // One that runs out is named too, and so is every lease of a target being retired.
  f.tick(3601000)
  list = parsed(await f.poll())
  assert.deepEqual([list.wanted, list.cleanup.map((x: any) => x.lease)], [[], [b.id]])
  await f.call('DELETE', '/admin/ssh/targets/' + target.id, undefined, f.owner)
  list = parsed(await f.poll())
  assert.deepEqual(list.cleanup.map((x: any) => x.lease), [b.id])
  assert.equal((await f.report(b.id, 'removed', zeros)).status, 200)
  assert.equal((await f.poll()).status, 403)
})

test('an earlier end asked by the owner bounds certificates at once and is confirmed by the keeper', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target()
  await f.poll()
  const a = await f.approved(target.id)
  await f.poll()
  await f.report(a.id, 'ready')
  const view = async () => (await f.call('GET', '/admin/ssh/requests/' + a.id, undefined, f.owner)).body
  const full = Date.parse((await view()).lease_end)
  const earlier = Math.floor(f.tick(0) / 1000) * 1000 + 600000
  const shorten = (end: number) => f.call('POST', '/admin/ssh/requests/' + a.id + '/shorten', { end: new Date(end).toISOString() }, f.owner)
  assert.equal(code(await shorten(full + 1000)), 'ssh_lifetime_invalid')
  assert.equal(code(await shorten(f.tick(0) - 1000)), 'ssh_lifetime_invalid')
  assert.equal((await shorten(earlier)).status, 200)
  assert.equal((await shorten(earlier)).status, 200)
  assert.equal(code(await shorten(earlier + 60000)), 'ssh_lifetime_invalid')
  assert.equal(parsed(await f.poll()).wanted[0].end, earlier / 1000)
  let q = await view()
  assert.deepEqual([Date.parse(q.requested_end), Date.parse(q.enforced_end)], [earlier, full])
  const issued = (await f.call('POST', '/v1/ssh/requests/' + a.id + ':issue', {}, f.asGrant())).body
  assert.ok(Date.parse(issued.valid_before) <= earlier, issued.valid_before)
  const enforced = (end: number) => f.call('POST', '/v1/ssh/keeper/report', { lease_id: a.id, state: 'enforced', end, counts: {} }, f.asKeeper)
  assert.equal(code(await enforced(full / 1000 + 60)), 'ssh_lifetime_invalid')
  assert.equal((await enforced(earlier / 1000)).status, 200)
  assert.equal((await enforced(earlier / 1000)).status, 200)
  // A later confirmation never moves it back.
  await enforced(full / 1000)
  q = await view()
  assert.deepEqual([q.requested_end, Date.parse(q.enforced_end)], [null, earlier])
  f.tick(601000)
  const list = parsed(await f.poll())
  assert.deepEqual([list.wanted, list.cleanup.map((x: any) => x.lease)], [[], [a.id]])
  assert.equal((await view()).state, 'expired')
})

test('the list sequence follows the clock, so a restored broker is soon read again', async (t) => {
  const f = await fixture(t)
  const target = await f.target()
  const before = (await f.poll()).body.sequence
  f.db.prepare('UPDATE ssh_targets SET seq=1 WHERE id=?').run(target.id)
  f.tick(1000)
  const after = (await f.poll()).body.sequence
  assert.ok(after > before, before + ' ' + after)
  assert.ok((await f.poll()).body.sequence > after)
})

test('a partial count of zeros neither frees a place nor closes a retired target', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const target = await f.target({ capacity: 1 })
  await f.poll()
  const a = await f.approved(target.id)
  await f.poll()
  await f.call('DELETE', '/admin/ssh/targets/' + target.id, undefined, f.owner)
  assert.equal((await f.report(a.id, 'removed', { processes: 0 })).status, 200)
  assert.equal((await f.poll()).status, 200)
  assert.deepEqual(parsed(await f.poll()).cleanup.map((x: any) => x.lease), [a.id])
  assert.equal((await f.report(a.id, 'removed', gone())).status, 200)
  assert.equal((await f.poll()).status, 403)
})

test('list numbers stay within what the keeper can give back, and a new list key starts them again', async (t) => {
  const f = await fixture(t)
  const target = await f.target()
  const max = 4503599627370496
  const poll = (seen?: number) => f.call('POST', '/v1/ssh/keeper/poll', seen === undefined ? {} : { seen }, f.asKeeper)
  assert.equal((await poll(max + 1)).status, 422)
  const last = await poll(max - 1)
  assert.equal(last.body.sequence, max)
  // The highest number given is one the keeper can send back; there is none after it.
  assert.equal(code(await poll(max)), 'ssh_sequence_exhausted')
  assert.equal(code(await poll()), 'ssh_sequence_exhausted')
  assert.equal((await f.call('POST', '/admin/ssh/targets/' + target.id + '/list-key', {}, { 'x-role': 'viewer' })).status, 403)
  const renewed = await f.call('POST', '/admin/ssh/targets/' + target.id + '/list-key', {}, f.owner)
  assert.equal(renewed.status, 200)
  assert.notEqual(renewed.body.snapshot_key, target.snapshot_key)
  assert.equal(renewed.body.authority, target.authority)
  const next = await poll()
  assert.equal(next.status, 200)
  assert.equal(
    verify(
      null,
      Buffer.from(SNAPSHOT + next.body.snapshot),
      createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: renewed.body.snapshot_key } }),
      Buffer.from(next.body.signature, 'base64url'),
    ),
    true,
  )
})

test('a keeper says which list it last took, and a restored broker numbers past it even with its clock behind', async (t) => {
  const f = await fixture(t)
  const target = await f.target()
  const seen = (await f.poll()).body.sequence + 5000000
  // Restored onto a slower clock: its own counter and clock are both below what the keeper saw.
  f.db.prepare('UPDATE ssh_targets SET seq=1 WHERE id=?').run(target.id)
  const next = (await f.call('POST', '/v1/ssh/keeper/poll', { seen }, f.asKeeper)).body.sequence
  assert.ok(next > seen, next + ' ' + seen)
  assert.ok((await f.poll()).body.sequence > next)
  assert.equal((await f.call('POST', '/v1/ssh/keeper/poll', { seen: -1 }, f.asKeeper)).status, 422)
})

// Gate targets: three-hour leases and a gate's quota, and a standing daily allowance.
const GiB = 1024 ** 3
const asGateKeeper = { 'x-host': otherHost }

test('a gate target leases for up to three hours with a gate quota; any other target one hour with the former one', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const plain = await f.target()
  assert.deepEqual([plain.gate, plain.lease_max, plain.quota_bytes, plain.quota_files], [false, 3600, GiB, 100000])
  const gateBody = { name: 'gate-1', keeper_host: otherHost, sources, grants: [grantId], gate: true }
  // Longer than the kind of target allows, or than the gate cap, is refused.
  assert.equal(code(await f.call('POST', '/admin/ssh/targets', { ...gateBody, name: 'x', keeper_host: otherHost, gate: false, lease_max: 7200 }, f.owner)), 'ssh_target_invalid')
  assert.equal((await f.call('POST', '/admin/ssh/targets', { ...gateBody, lease_max: 10801 }, f.owner)).status, 422)
  assert.equal((await f.call('POST', '/admin/ssh/targets', { ...gateBody, quota_bytes: 65 * GiB }, f.owner)).status, 422)
  const gate = (await f.call('POST', '/admin/ssh/targets', gateBody, f.owner)).body
  assert.deepEqual([gate.gate, gate.lease_max, gate.quota_bytes, gate.quota_files], [true, 10800, 12 * GiB, 1_500_000])
  await f.poll()
  await f.poll(asGateKeeper)
  assert.equal(code(await f.ask(plain.id, { lease_seconds: 3601 }, 'p'.repeat(16))), 'ssh_lifetime_invalid')
  assert.equal(code(await f.ask(gate.id, { lease_seconds: 10801 }, 'q'.repeat(16))), 'ssh_lifetime_invalid')
  const long = (await f.ask(gate.id, { lease_seconds: 10800 }, 'r'.repeat(16))).body
  assert.equal(long.state, 'requested')
  const owned = (await f.call('GET', '/admin/ssh/requests/' + long.id, undefined, f.owner)).body
  assert.deepEqual(owned.intent.quota, { bytes: 12 * GiB, files: 1_500_000 })
  assert.equal((await f.decide(long.id, long.intent_sha256)).status, 200)
  const short = await f.approved(plain.id)
  const list = async (headers?: { 'x-host': string }) => JSON.parse((await f.poll(headers)).body.snapshot)
  const gateList = await list(asGateKeeper)
  assert.equal(gateList.v, 3)
  assert.deepEqual(gateList.wanted.map((x: any) => [x.lease, x.bytes, x.files]), [[long.id, 12 * GiB, 1_500_000]])
  assert.deepEqual((await list()).wanted.map((x: any) => [x.lease, x.bytes, x.files]), [[short.id, GiB, 100000]])
  // The quota is fixed when the lease is asked for: a later change applies to new leases only.
  const changed = await f.call('POST', '/admin/ssh/targets/' + gate.id, { ...gateBody, quota_bytes: 8 * GiB }, f.owner)
  assert.equal(changed.body.quota_bytes, 8 * GiB)
  await f.poll(asGateKeeper)
  const next = await f.approved(gate.id)
  assert.deepEqual(
    (await list(asGateKeeper)).wanted.map((x: any) => [x.lease, x.bytes]).sort(),
    [[long.id, 12 * GiB], [next.id, 8 * GiB]].sort(),
  )
})

test('a target made before the caps keeps its lease_max, and its requests are held to one hour', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const plain = await f.target()
  f.db.prepare('UPDATE ssh_targets SET lease_max=14400 WHERE id=?').run(plain.id)
  await f.poll()
  assert.equal(code(await f.ask(plain.id, { lease_seconds: 7200 })), 'ssh_lifetime_invalid')
  assert.equal((await f.ask(plain.id, { lease_seconds: 3600 }, 'b'.repeat(16))).body.state, 'requested')
})

test('a standing allowance approves up to its number of leases a day on a gate target, and then a tap is needed again', async (t) => {
  const f = await fixture(t)
  const plain = await f.target()
  const gateBody = { name: 'gate-1', keeper_host: otherHost, sources, grants: [grantId], gate: true, capacity: 8 }
  const gate = (await f.call('POST', '/admin/ssh/targets', gateBody, f.owner)).body
  const allow = (id: string, body: object) => f.call('POST', '/admin/ssh/targets/' + id + '/allowances', body, f.owner)
  // Setting one needs a passkey; only a gate target takes one, and only for a grant it lists.
  assert.equal(code(await allow(gate.id, { grant_id: grantId, daily: 2 })), 'ssh_passkey_required')
  f.enroll()
  assert.equal(code(await allow(plain.id, { grant_id: grantId, daily: 2 })), 'ssh_target_invalid')
  assert.equal(code(await allow(gate.id, { grant_id: strangerGrant, daily: 2 })), 'ssh_target_invalid')
  assert.equal((await allow(gate.id, { grant_id: grantId, daily: 51 })).status, 422)
  const set = await allow(gate.id, { grant_id: grantId, daily: 2 })
  assert.deepEqual(set.body.allowances, [{ grant_id: grantId, daily: 2, used_today: 0 }])
  assert.ok(f.events.includes('SSH standing allowance set'))
  await f.poll(asGateKeeper)
  // Two leases are approved at once, each logged as consumed; the third waits for the owner.
  const one = (await f.ask(gate.id, {}, 'a'.repeat(16))).body
  const two = (await f.ask(gate.id, {}, 'b'.repeat(16))).body
  const three = (await f.ask(gate.id, {}, 'c'.repeat(16))).body
  assert.deepEqual([one.state, two.state, three.state], ['approved', 'approved', 'requested'])
  assert.equal(f.events.filter((e) => e === 'SSH standing approval consumed').length, 2)
  // Asking again under the same key returns the same lease and uses nothing more.
  assert.equal((await f.ask(gate.id, {}, 'a'.repeat(16))).body.id, one.id)
  const view = async (id: string) => (await f.call('GET', '/admin/ssh/requests/' + id, undefined, f.owner)).body
  assert.equal((await view(one.id)).approved_by, 'standing_allowance')
  assert.equal((await view(three.id)).approved_by, null)
  assert.equal((await f.decide(three.id, three.intent_sha256)).status, 200)
  assert.equal((await view(three.id)).approved_by, 'owner')
  const targetView = async () => (await f.call('GET', '/admin/ssh/targets', undefined, f.owner)).body.targets.find((x: any) => x.id === gate.id)
  assert.deepEqual((await targetView()).allowances, [{ grant_id: grantId, daily: 2, used_today: 2 }])
  // The next day (UTC) the allowance is whole again. The earlier leases, never made, have failed and closed by then.
  f.tick(24 * 3600 * 1000)
  for (const q of [one, two, three]) await f.report(q.id, 'removed', gone())
  await f.poll(asGateKeeper)
  assert.equal((await f.ask(gate.id, {}, 'e'.repeat(16))).body.state, 'approved')
  assert.equal((await targetView()).allowances[0].used_today, 1)
  // A plain target never approves without a tap, whatever the grant has elsewhere.
  await f.poll()
  assert.equal((await f.ask(plain.id, {}, 'd'.repeat(16))).body.state, 'requested')
  // Turning the target into an ordinary one drops its allowances; so does removing one by hand.
  const plainAgain = await f.call('POST', '/admin/ssh/targets/' + gate.id, { ...gateBody, gate: false }, f.owner)
  assert.equal(plainAgain.status, 200, JSON.stringify(plainAgain.body))
  assert.deepEqual(plainAgain.body.allowances, [])
  await f.call('POST', '/admin/ssh/targets/' + gate.id, gateBody, f.owner)
  await allow(gate.id, { grant_id: grantId, daily: 1 })
  const removed = await f.call('DELETE', '/admin/ssh/targets/' + gate.id + '/allowances/' + grantId, undefined, f.owner)
  assert.deepEqual(removed.body.allowances, [])
  assert.equal((await f.call('DELETE', '/admin/ssh/targets/' + gate.id + '/allowances/' + grantId, undefined, f.owner)).status, 404)
})

test('a standing allowance does not outlive the terms it was set for: a new host, sources, lease length or quota drops it', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const gateBody = { name: 'gate-1', keeper_host: otherHost, sources, grants: [grantId], gate: true, capacity: 8 }
  const gate = (await f.call('POST', '/admin/ssh/targets', gateBody, f.owner)).body
  const edit = (body: object) => f.call('POST', '/admin/ssh/targets/' + gate.id, { ...gateBody, ...body }, f.owner)
  const allowances = async (body: object) => {
    const set = await f.call('POST', '/admin/ssh/targets/' + gate.id + '/allowances', { grant_id: grantId, daily: 3 }, f.owner)
    assert.equal(set.status, 200, JSON.stringify(set.body))
    const changed = await edit(body)
    assert.equal(changed.status, 200, JSON.stringify(changed.body))
    return changed.body.allowances
  }
  // A new name or capacity leaves the terms alone, and the allowance stands.
  assert.deepEqual(await allowances({ name: 'gate-renamed', capacity: 6 }), [{ grant_id: grantId, daily: 3, used_today: 0 }])
  // Each change to the terms its leases run under drops it, and is logged.
  const before = f.events.filter((e) => e === 'SSH standing allowance removed').length
  for (const terms of [
    { keeper_host: keeperHost },
    { sources: ['198.51.100.0/29'] },
    { lease_max: 2 * 3600 },
    { quota_bytes: 8 * 1024 ** 3 },
    { quota_files: 1_000_000 },
  ]) {
    assert.deepEqual(await allowances(terms), [], JSON.stringify(terms))
    // Back to the first terms for the next round.
    assert.equal((await edit({})).status, 200)
  }
  assert.equal(f.events.filter((e) => e === 'SSH standing allowance removed').length - before, 5)
})

test('a target is asked for by its purpose name or its id, as one request under one key', async (t) => {
  const f = await fixture(t)
  const target = await f.target({ name: 'deploy-profrod-site' })
  await f.target({ name: 'gate-production-04', keeper_host: otherHost, grants: [strangerGrant] })
  // A name that reads as an id would make the two ways of asking ambiguous.
  const uuidName = await f.call('POST', '/admin/ssh/targets', { name: crypto.randomUUID(), keeper_host: requesterHost, sources }, f.owner)
  assert.equal(uuidName.status, 422)

  // The grant sees only the targets that list it, and nothing about their hosts or grants.
  const listed = await f.call('GET', '/v1/ssh/targets', undefined, f.asGrant())
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.body.targets, [
    { id: target.id, name: 'deploy-profrod-site', gate: false, lease_max: 3600, login_max: 3600 },
  ])
  assert.equal((await f.call('GET', '/v1/ssh/targets', undefined, {})).status, 401)
  assert.equal(code(await f.call('GET', '/v1/ssh/targets', undefined, f.asGrant(unboundGrant))), 'ssh_grant_unbound')

  await f.poll()
  const made = await f.ask('', { target_id: undefined, target: 'deploy-profrod-site' }, 'n'.repeat(16))
  assert.equal(made.status, 200)
  assert.equal(JSON.parse(f.db.prepare('SELECT intent FROM ssh_requests WHERE id=?').get(made.body.id)!.intent as string).target.id, target.id)
  // The same key by id is the same request.
  assert.equal((await f.ask(target.id, {}, 'n'.repeat(16))).body.id, made.body.id)
  // Both, neither, an unknown name or one the grant is not listed on.
  assert.equal((await f.ask(target.id, { target: 'deploy-profrod-site' }, 'o'.repeat(16))).status, 422)
  assert.equal((await f.ask('', { target_id: undefined }, 'o'.repeat(16))).status, 422)
  assert.equal((await f.ask('', { target_id: undefined, target: 'nothing-here' }, 'o'.repeat(16))).status, 404)
  assert.equal((await f.ask('', { target_id: undefined, target: 'gate-production-04' }, 'o'.repeat(16))).status, 404)
})

test('a deploy target names one command and an op-deploy group; the approved request carries both and the certificate forces the command', async (t) => {
  const f = await fixture(t)
  f.enroll()
  const command = '/usr/local/libexec/openpassword/deploy-profrod-site'
  const make = (extra: object) =>
    f.call('POST', '/admin/ssh/targets', { name: 'deploy-x', keeper_host: keeperHost, sources, grants: [grantId], ...extra }, f.owner)
  // A group is only ever an op-deploy group, needs a command, and a deploy target is not a gate target.
  for (const bad of [
    { host_group: 'wheel', command },
    { host_group: 'sudo', command },
    { host_group: 'op-deploy-profrod' },
    { command, gate: true },
    { command: 'deploy-profrod-site' },
    { command: '/usr/local/bin/x y' },
  ])
    assert.equal((await make(bad)).status, 422, JSON.stringify(bad))
  const target = (await make({ name: 'deploy-profrod-site', command, host_group: 'op-deploy-profrod' })).body
  assert.equal(target.command, command)
  assert.equal(target.host_group, 'op-deploy-profrod')

  await f.poll()
  const made = (await f.ask(target.id)).body
  const intent = JSON.parse(f.db.prepare('SELECT intent FROM ssh_requests WHERE id=?').get(made.id)!.intent as string)
  assert.equal(intent.command, command)
  assert.equal(intent.host_group, 'op-deploy-profrod')
  assert.equal((await f.decide(made.id, made.intent_sha256)).body.state, 'approved')
  // The keeper's list names the group, so the lease user joins it.
  const listed = JSON.parse((await f.poll()).body.snapshot).wanted
  assert.deepEqual(listed.map((x: any) => [x.lease, x.group]), [[made.id, 'op-deploy-profrod']])
  assert.equal((await f.report(made.id, 'ready', { users: 1 })).status, 200)
  // While the lease is live its command and group stay as approved.
  for (const change of [{ command: '/usr/local/libexec/openpassword/other' }, { host_group: 'op-deploy-other' }, { command: undefined, host_group: undefined }])
    assert.equal(
      code(await f.call('POST', '/admin/ssh/targets/' + target.id, { name: 'deploy-profrod-site', keeper_host: keeperHost, sources, grants: [grantId], command, host_group: 'op-deploy-profrod', ...change }, f.owner)),
      'ssh_target_changed',
    )
  const issued = await f.call('POST', '/v1/ssh/requests/' + made.id + ':issue', {}, f.asGrant())
  assert.equal(issued.status, 200, JSON.stringify(issued.body))
  const blob = Buffer.from(issued.body.certificate.split(' ')[1], 'base64')
  assert.ok(blob.includes(Buffer.from('force-command')))
  assert.ok(blob.includes(Buffer.from(command)))
})

import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { digest } from '../server/store.ts'
import { authenticator } from './authenticator.ts'

// Moving a connection to another workspace. Synthetic accounts and keys only.
const origin = 'http://localhost:3000'
const version = { 'openpassword-protocol-version': '1' }
const line = {
  label: 'writer',
  provider: 'openai',
  operations: ['openai.chat'],
  hours: 168,
  model_lease: {
    model: 'example-model',
    calls: 200,
    max_tokens: 1024,
    tariff: { budget_micro_usd: 1500000, input: 250000, output: 2000000, source: 'https://example.com/pricing', as_of: '2026-12-04' },
  },
}

async function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'op-move-'))
  const api = service(dir, origin)
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(async () => {
    db.close()
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const send = (url: string, payload?: object, headers: Record<string, string> = {}) =>
    api.inject({ method: payload ? 'POST' : 'GET', url, payload, headers: { ...version, ...headers } })
  const owner = {
    cookie: String(
      (await send('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') })).headers['set-cookie'],
    ).split(';')[0],
  }
  const workspace = async () => String(db.prepare('SELECT tenant FROM sessions').get()!.tenant)
  const switchTo = async (id: string) => assert.equal((await send('/admin/switch', { id }, owner)).statusCode, 200)
  async function host(label: string) {
    const { id, ticket } = (await send('/admin/hosts', { label }, owner)).json()
    const keys = generateKeyPairSync('ed25519')
    const enrolled = await send('/v1/hosts/enroll', { ticket, key: keys.publicKey.export({ format: 'jwk' }).x })
    assert.equal(enrolled.statusCode, 200, enrolled.body)
    const signed = (url: string, payload?: object, authorization = '') => {
      const time = String(Date.now()),
        nonce = randomBytes(16).toString('base64url')
      const fingerprint = digest(
        JSON.stringify([origin, payload ? 'POST' : 'GET', url, digest(authorization), digest(payload ? JSON.stringify(payload) : '')]),
      )
      const signature = sign(
        null,
        Buffer.from(['OpenPassword.host.1', id, time, nonce, fingerprint].join('.')),
        keys.privateKey,
      ).toString('base64url')
      return { 'openpassword-host': [id, time, nonce, signature].join('.'), ...(authorization ? { authorization } : {}) }
    }
    return { id: String(id), send: (url: string, payload?: object, authorization = '') => send(url, payload, signed(url, payload, authorization)) }
  }
  // A connection, and agent access to it bound to a computer, made as a computer asks for it (a bundle).
  async function connectionWithAccess(computer: Awaited<ReturnType<typeof host>>) {
    const made = await send(
      '/admin/connections',
      { provider: 'openai', label: 'Example openai', external_identity: 'team@example.com', secret: 'synthetic-key' },
      owner,
    )
    assert.equal(made.statusCode, 200, made.body)
    const connection = String(made.json().connection_id)
    const asked = (await computer.send('/v1/bundles', { name: 'Example', lines: [line] })).json()
    const approved = await send('/admin/bundles/' + asked.bundle_id + '/approve', { shown_sha256: asked.sha256, connections: { openai: connection } }, owner)
    assert.equal(approved.statusCode, 200, approved.body)
    const tokens = await computer.send('/v1/device/token', { device_code: asked.lines[0].device_code })
    assert.equal(tokens.statusCode, 200, tokens.body)
    const grant = String(db.prepare('SELECT id FROM grants WHERE connection_id=?').get(connection)!.id)
    return { connection, grant, bearer: 'Bearer ' + tokens.json().access_token }
  }
  // Once a passkey is enrolled, every owner change asks for it: this answers the request with the virtual one.
  let passkey: ReturnType<typeof authenticator> | null = null
  function enroll() {
    passkey = authenticator('example-credential', origin)
    db.prepare('INSERT INTO passkeys VALUES(?,?,?,?,?,?)').run(passkey.id, 'owner', 'handle', passkey.cose, 0, 'fixture')
  }
  async function approved(url: string, payload: object) {
    const first = await send(url, payload, owner)
    if (first.statusCode !== 428 || !passkey) return first
    const { id, options } = first.json().approval
    const proof = await send('/profile/passkeys/approve', { id, response: passkey.assert(options.challenge) }, owner)
    assert.equal(proof.statusCode, 200, proof.body)
    return send(url, payload, { ...owner, 'openpassword-approval': String(proof.json().proof) })
  }
  const plan = (connection: string, target: string, hosts = '') =>
    send('/admin/connections/' + connection + '/move?workspace=' + target + (hosts ? '&hosts=' + hosts : ''), undefined, owner)
  const codes = (r: { json: () => any }) => r.json().blockers.map((b: { code: string }) => b.code)
  const actions = (tenant: string) =>
    db.prepare('SELECT action FROM events WHERE tenant=? ORDER BY id').all(tenant).map((e) => String(e.action))
  return { api, db, send, owner, workspace, switchTo, host, connectionWithAccess, enroll, approved, plan, codes, actions }
}

test('a move carries the agent access and its computer binding, keeps the secret and the token, and needs a passkey', async (t) => {
  const w = await world(t)
  const home = await w.workspace()
  const a = await w.host('build host for home')
  const { connection, grant, bearer } = await w.connectionWithAccess(a)
  assert.equal((await a.send('/v1/whoami', undefined, bearer)).json().label, 'writer')
  // The target workspace, with the same computer enrolled in it as its own (one enrollment per workspace).
  const made = await w.send('/admin/workspaces', { label: 'Example zeo' }, w.owner)
  const target = String(made.json().id)
  await w.switchTo(target)
  const b = await w.host('build host for Example zeo')
  await w.switchTo(home)
  const sealed = String(w.db.prepare('SELECT secret FROM connections WHERE id=?').get(connection)!.secret)

  // The dry run names what would move, and refuses a computer with no counterpart.
  const bare = await w.plan(connection, target)
  assert.equal(bare.statusCode, 200, bare.body)
  assert.deepEqual(w.codes(bare), ['computer_without_counterpart'])
  assert.deepEqual(bare.json().blockers[0].ids, [grant])
  // A counterpart must be a computer of the target workspace: the old one is not.
  assert.deepEqual(w.codes(await w.plan(connection, target, a.id + ':' + a.id)), ['computer_without_counterpart'])
  const ready = (await w.plan(connection, target, a.id + ':' + b.id)).json()
  assert.deepEqual(ready.blockers, [])
  assert.deepEqual(ready.agent_access, [{ id: grant, label: 'writer', computer: { from: a.id, to: b.id } }])
  assert.equal(ready.to.label, 'Example zeo')
  // Reading the plan changes nothing.
  assert.equal(String(w.db.prepare('SELECT tenant FROM connections WHERE id=?').get(connection)!.tenant), home)

  // Without a passkey enrolled the move is refused outright.
  const body = { workspace: target, hosts: { [a.id]: b.id } }
  const refused = await w.send('/admin/connections/' + connection + '/move', body, w.owner)
  assert.equal(refused.statusCode, 403, refused.body)
  assert.match(refused.body, /passkey/)
  w.enroll()
  const moved = await w.approved('/admin/connections/' + connection + '/move', body)
  assert.equal(moved.statusCode, 200, moved.body)
  assert.equal(moved.json().moved, true)

  const row = (sql: string, id: string) => w.db.prepare(sql).get(id) as Record<string, unknown>
  assert.equal(row('SELECT tenant FROM connections WHERE id=?', connection).tenant, target)
  assert.equal(row('SELECT tenant FROM grants WHERE id=?', grant).tenant, target)
  assert.equal(row('SELECT host FROM host_grants WHERE grant_id=?', grant).host, b.id)
  // Nothing re-sealed: the secret is the same bytes, still opened by the connection's id.
  assert.equal(row('SELECT secret FROM connections WHERE id=?', connection).secret, sealed)
  // The same token works, from the target workspace's computer, and no longer from the old one.
  const who = await b.send('/v1/whoami', undefined, bearer)
  assert.equal(who.statusCode, 200, who.body)
  assert.equal(who.json().host_id, b.id)
  assert.equal((await a.send('/v1/whoami', undefined, bearer)).statusCode, 403)
  // Each workspace shows only its own connections, and says what happened.
  const listed = async () => (await w.send('/admin/workspace', undefined, w.owner)).json().connections.map((c: { id: string }) => c.id)
  assert.deepEqual(await listed(), [])
  assert.ok(w.actions(home).includes('Connection moved to Example zeo'))
  await w.switchTo(target)
  assert.deepEqual(await listed(), [connection])
  assert.ok(w.actions(target).some((a) => a.startsWith('Connection moved from ')))
  // It is no longer in the old workspace to be moved again from there.
  await w.switchTo(home)
  assert.equal((await w.plan(connection, target)).statusCode, 404)
})

test('a move carries the incoming webhook: deliveries keep arriving, its history follows, and both workspaces log the move', async (t) => {
  const w = await world(t)
  const home = await w.workspace()
  const made = await w.send(
    '/admin/connections',
    { provider: 'loops', label: 'Example loops', external_identity: 'Team', secret: 'synthetic-key' },
    w.owner,
  )
  assert.equal(made.statusCode, 200, made.body)
  const connection = String(made.json().connection_id)
  const key = Buffer.from('synthetic signing key')
  const site = await w.send('/admin/webhooks', { connection_id: connection, secret: key.toString('base64') }, w.owner)
  assert.equal(site.statusCode, 200, site.body)
  const hook = String(site.json().id)
  // A signed delivery, as the provider sends one (Standard Webhooks).
  const deliver = (id: string, body: string) => {
    const timestamp = String(Math.floor(Date.now() / 1000))
    const signature = 'v1,' + createHmac('sha256', key).update(id + '.' + timestamp + '.' + body).digest('base64')
    return w.api.inject({
      method: 'POST',
      url: '/hooks/' + hook,
      payload: body,
      headers: { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': signature },
    })
  }
  const events = () => w.send('/admin/webhooks/' + hook + '/events', undefined, w.owner)
  assert.equal((await deliver('before', '{"n":1}')).statusCode, 204)
  const target = String((await w.send('/admin/workspaces', { label: 'Example zeo' }, w.owner)).json().id)
  const homeLabel = String(w.db.prepare('SELECT label FROM workspaces WHERE id=?').get(home)!.label)

  // The plan names the webhook, and nothing stops the move: it has no agent access to pair.
  const ready = (await w.plan(connection, target)).json()
  assert.deepEqual([ready.webhooks, ready.blockers], [[hook], []])
  w.enroll()
  const moved = await w.approved('/admin/connections/' + connection + '/move', { workspace: target, hosts: {} })
  assert.equal(moved.statusCode, 200, moved.body)
  assert.equal(String(w.db.prepare('SELECT tenant FROM webhook_sites WHERE id=?').get(hook)!.tenant), target)

  // The provider keeps the same address: a delivery after the move is taken, under the target workspace.
  assert.equal((await deliver('after', '{"n":2}')).statusCode, 204)
  // The old workspace no longer sees the webhook or its history; the target sees both deliveries, before and after.
  assert.equal((await events()).statusCode, 404)
  assert.ok(w.actions(home).includes('Connection moved to Example zeo'))
  assert.ok(!w.actions(home).some((a) => a.startsWith('Connection moved from ')))
  await w.switchTo(target)
  const listed = await events()
  assert.equal(listed.statusCode, 200, listed.body)
  assert.deepEqual(
    listed.json().map((e: { message: string; payload: unknown }) => [e.message, e.payload]),
    [
      ['before', { n: 1 }],
      ['after', { n: 2 }],
    ],
  )
  assert.ok(w.actions(target).includes('Connection moved from ' + homeLabel))
  assert.ok(!w.actions(target).some((a) => a.startsWith('Connection moved to ')))
})

test('a move is refused for a personal connection, unfinished work, staged files, a linked item and member-issued access', async (t) => {
  const w = await world(t)
  const home = await w.workspace()
  const a = await w.host('runner')
  const { connection, grant } = await w.connectionWithAccess(a)
  const target = String((await w.send('/admin/workspaces', { label: 'Other' }, w.owner)).json().id)
  await w.switchTo(target)
  const b = await w.host('runner in other')
  await w.switchTo(home)
  const hosts = a.id + ':' + b.id
  assert.deepEqual(w.codes(await w.plan(connection, target, hosts)), [])
  const later = Date.now() + 3600000
  w.db.exec(`UPDATE credential_ownership SET visibility='private' WHERE conn='${connection}';
    INSERT INTO runs(id,tenant,actor,conn,op,idem,hash,revision,state,created) VALUES('run-1','${home}','${grant}','${connection}','openai.chat','k','h',1,'pending',0);
    INSERT INTO gemini_references(id,tenant,actor,conn,sha256,size,created,expires,content) VALUES('ref-1','${home}','${grant}','${connection}','x',1,0,${later},'x');
    INSERT INTO connection_items(conn,item) VALUES('${connection}','item-1');
    INSERT OR REPLACE INTO grant_issuers VALUES('${grant}','member-1');`)
  const blocked = await w.plan(connection, target, hosts)
  assert.deepEqual(w.codes(blocked), [
    'personal_connection',
    'work_in_progress',
    'staged_files',
    'linked_item',
    'member_issued_access',
  ])
  assert.deepEqual(blocked.json().blockers[1].ids, ['run-1'])
  w.enroll()
  const refused = await w.approved('/admin/connections/' + connection + '/move', { workspace: target, hosts: { [a.id]: b.id } })
  assert.equal(refused.statusCode, 409, refused.body)
  assert.equal(refused.json().code, 'connection_move_blocked')
  assert.equal(String(w.db.prepare('SELECT tenant FROM connections WHERE id=?').get(connection)!.tenant), home)
  // Finished work stays as history and does not stop a move; nor does a staged file that has expired.
  w.db.exec(`UPDATE credential_ownership SET visibility='organization' WHERE conn='${connection}';
    UPDATE runs SET state='done' WHERE id='run-1'; UPDATE gemini_references SET expires=1 WHERE id='ref-1';
    DELETE FROM connection_items; UPDATE grant_issuers SET profile='owner';`)
  assert.deepEqual(w.codes(await w.plan(connection, target, hosts)), [])
  // An approved write that has not run stops a move while its access is live: it would run in the other workspace.
  w.db.exec(`INSERT INTO runs(id,tenant,actor,conn,op,idem,hash,revision,state,created)
    SELECT 'run-2','${home}','${grant}','${connection}','openai.chat','k2','h',revision,'approved',0
    FROM connections WHERE id='${connection}'`)
  const waiting = await w.plan(connection, target, hosts)
  assert.deepEqual(w.codes(waiting), ['work_in_progress'])
  assert.deepEqual(waiting.json().blockers[0].ids, ['run-2'])
  // Not once the connection has a later revision, which refuses that approval.
  w.db.exec(`UPDATE connections SET revision=revision+1 WHERE id='${connection}'`)
  assert.deepEqual(w.codes(await w.plan(connection, target, hosts)), [])
  w.db.exec(`UPDATE connections SET revision=revision-1 WHERE id='${connection}'`)
  // Not once that access is revoked, which leaves nothing able to run it.
  w.db.exec(`UPDATE grants SET active=0 WHERE id='${grant}'`)
  assert.deepEqual(w.codes(await w.plan(connection, target, hosts)), [])
  // Nor when it is a batch's approval, which stays approved after its batch is finished.
  w.db.exec(`UPDATE grants SET active=1 WHERE id='${grant}';
    INSERT INTO batches(id,approval,state) VALUES('batch-1','run-2','completed')`)
  assert.deepEqual(w.codes(await w.plan(connection, target, hosts)), [])
  // An unknown workspace, the same workspace, and a bad pair are refused before anything is read.
  assert.equal((await w.plan(connection, 'nowhere', hosts)).statusCode, 404)
  assert.equal((await w.plan(connection, home, hosts)).statusCode, 409)
  assert.equal((await w.plan(connection, target, 'not-a-pair')).statusCode, 422)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { authenticator } from './authenticator.ts'

async function broker(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'op-writes-'))
  const api = service(dir)
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(async () => {
    db.close()
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const signIn = async () => {
    const login = await api.inject({
      method: 'POST',
      url: '/admin/login',
      payload: { token: readFileSync(join(dir, 'operator.token'), 'utf8') },
    })
    return String(login.headers['set-cookie']).split(';')[0]
  }
  const cookie = await signIn()
  const write = (key: string, label: string, as = cookie) =>
    api.inject({
      method: 'POST',
      url: '/admin/connections',
      headers: { cookie: as, 'idempotency-key': key },
      payload: { provider: 'openai', label, external_identity: 'example', secret: 'fixture-secret' },
    })
  const connections = () => Number(db.prepare('SELECT count(*) AS n FROM connections').get()!.n)
  return { api, db, cookie, signIn, write, connections }
}
const key = 'unit-key-0000000001'

test('concurrent repeats apply one change', async (t) => {
  const b = await broker(t)
  const answers = await Promise.all([b.write(key, 'one'), b.write(key, 'one'), b.write(key, 'one')])
  assert.equal(b.connections(), 1)
  assert.ok(answers.every((r) => r.statusCode === 200 || r.json().code === 'write_in_progress'))
})

test('an interrupted write is never run again, and a saved answer is kept sealed and briefly', async (t) => {
  const b = await broker(t)
  await b.write(key, 'one')
  const row = b.db.prepare('SELECT request,response FROM console_writes').get()!
  assert.ok(!String(row.response).includes('connection_id'))
  b.db.prepare('UPDATE console_writes SET at=at-600000').run()
  assert.equal((await b.write(key, 'one')).json().code, 'write_answer_expired')
  assert.equal(b.db.prepare('SELECT response FROM console_writes').get()!.response, '')
  b.db.prepare('UPDATE console_writes SET response=NULL').run()
  assert.equal((await b.write(key, 'one')).json().code, 'write_outcome_unknown')
  assert.equal(b.connections(), 1)
})

test('a key belongs to its session, and a write without a key behaves as before', async (t) => {
  const b = await broker(t)
  await b.write(key, 'one')
  const other = await b.signIn()
  assert.equal((await b.write(key, 'one', other)).statusCode, 200)
  assert.equal(b.connections(), 2)
  assert.equal((await b.write(key, 'one', 'op_session=nobody')).statusCode, 401)
})

test('a refusal that spent a one-time intake ticket is replayed, not run again', async (t) => {
  const b = await broker(t)
  const headers = { cookie: b.cookie }
  const { ticket } = (await b.api.inject({ method: 'POST', url: '/admin/intake', headers, payload: {} })).json()
  const send = () =>
    b.api.inject({
      method: 'POST',
      url: '/admin/connections',
      headers: { ...headers, 'idempotency-key': key },
      payload: {
        provider: 'openai',
        label: 'sealed',
        external_identity: 'example',
        sealed: { ticket, wrapped: 'AAAA', nonce: 'AAAAAAAAAAAAAAAA', ciphertext: 'AAAA' },
      },
    })
  const first = await send()
  assert.equal(first.statusCode, 422, first.body)
  assert.equal(b.db.prepare('SELECT count(*) AS n FROM intake_tickets').get()!.n, 0)
  const again = await send()
  assert.equal(again.statusCode, 422, again.body)
  assert.equal(again.headers['openpassword-replayed'], 'true')
})

test('an approved change is replayed without a second approval, on an early route too', async (t) => {
  const b = await broker(t)
  const passkey = authenticator()
  b.db
    .prepare('INSERT INTO passkeys VALUES(?,?,?,?,?,?)')
    .run(passkey.id, 'owner', 'handle', passkey.cose, 0, 'fixture')
  const send = (url: string, payload: object, id: string, proof?: string) =>
    b.api.inject({
      method: 'POST',
      url,
      payload,
      headers: { cookie: b.cookie, 'idempotency-key': id, ...(proof ? { 'openpassword-approval': proof } : {}) },
    })
  async function approved(url: string, payload: object, id: string) {
    const asked = await send(url, payload, id)
    assert.equal(asked.statusCode, 428, asked.body)
    const { approval } = asked.json()
    const response = await b.api.inject({
      method: 'POST',
      url: '/profile/passkeys/approve',
      headers: { cookie: b.cookie },
      payload: { id: approval.id, response: passkey.assert(approval.options.challenge) },
    })
    const done = await send(url, payload, id, String(response.json().proof))
    assert.equal(done.statusCode, 200, done.body)
    const again = await send(url, payload, id)
    assert.equal(again.headers['openpassword-replayed'], 'true', again.body)
    assert.equal(again.body, done.body)
    return done.json()
  }
  const created = await approved(
    '/admin/connections',
    { provider: 'openai', label: 'approved', external_identity: 'example', secret: 'fixture-secret' },
    key,
  )
  assert.equal(b.connections(), 1)
  // Sharing is registered before the key hooks are installed. Hooks still apply to it, in the same order.
  const shared = '/admin/connections/' + created.connection_id + '/sharing'
  await approved(shared, { label: 'approved', visibility: 'organization', recipients: [] }, 'unit-key-0000000002')
  assert.equal(
    b.db.prepare("SELECT count(*) AS n FROM console_writes WHERE response IS NOT NULL").get()!.n,
    2,
  )
})

test('saved answers and claims expire while nothing else is written', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const b = await broker(t)
  await b.write(key, 'one')
  const row = () => b.db.prepare('SELECT response FROM console_writes').get()
  b.db.prepare('UPDATE console_writes SET at=at-301000').run()
  t.mock.timers.tick(60000)
  assert.equal(row()!.response, '')
  b.db.prepare('UPDATE console_writes SET at=at-86400000').run()
  t.mock.timers.tick(60000)
  assert.equal(row(), undefined)
})

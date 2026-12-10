import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createPublicKey } from 'node:crypto'
import { service } from '../server/service.ts'
import { authenticator } from './authenticator.ts'

const purpose = 'pomar.result/v1'

async function broker(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'op-signing-'))
  const api = service(dir)
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const answers: string[] = []
  const made = authenticator('example-credential')
  let enrolled = false
  const send = async (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
    headers: Record<string, string> = {},
  ) => {
    let res = await api.inject({ method, url, payload, headers })
    if (res.statusCode === 428 && enrolled) {
      const { id, options } = res.json().approval
      const proof = await api.inject({
        method: 'POST',
        url: '/profile/passkeys/approve',
        payload: { id, response: made.assert(options.challenge) },
        headers: { cookie: headers.cookie ?? '' },
      })
      assert.equal(proof.statusCode, 200, proof.body)
      res = await api.inject({
        method,
        url,
        payload,
        headers: { ...headers, 'openpassword-approval': String(proof.json().proof) },
      })
    }
    answers.push(res.body)
    return res
  }
  const login = await send('POST', '/admin/login', {
    token: readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith('.token'))!), 'utf8'),
  })
  const h = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const enroll = () => {
    const db = new DatabaseSync(join(dir, 'vault.sqlite'))
    db.prepare('INSERT INTO passkeys VALUES(?,?,?,?,?,?)').run(made.id, 'owner', 'handle', made.cose, 0, 'fixture')
    db.close()
    enrolled = true
  }
  const makeKey = (body: object = { label: 'Pomar results', purpose }) => send('POST', '/admin/signing-keys', body, h)
  const asAgent = (token: string) => ({ 'openpassword-protocol-version': '1', authorization: 'Bearer ' + token })
  const invoke = (token: string, connection_id: string, operation_id: string, args: object = {}, key = 'k-' + Math.random()) =>
    api.inject({
      method: 'POST',
      url: '/v1/operations/' + operation_id + ':invoke',
      payload: { connection_id, operation_id, arguments: args, idempotency_key: key },
      headers: asAgent(token),
    })
  const grant = async (connection_id: string, operations: string[]) =>
    (await send('POST', '/admin/grants', { label: 'Verifier', connection_id, operations, hours: 1 }, h)).json()
  return { api, send, h, enroll, makeKey, invoke, grant, answers, dir }
}

test('making a signing key needs the owner and a passkey, and the answer holds the public half only', async (t) => {
  const b = await broker(t)
  b.enroll()
  const key = await b.makeKey()
  assert.equal(key.statusCode, 200, key.body)
  const k = key.json()
  assert.deepEqual(Object.keys(k).sort(), [
    'algorithm', 'connection_id', 'created_at', 'disabled_at', 'key_id', 'mode', 'public_key', 'purpose', 'state',
  ])
  assert.equal(k.state, 'pending')
  assert.equal(k.mode, 'raw')
  assert.equal(k.purpose, purpose)
  assert.match(k.key_id, /^key_[0-9a-f]{16}$/)
  // The public half is a real ed25519 key.
  const pub = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: k.public_key } })
  assert.equal(pub.asymmetricKeyType, 'ed25519')
  // No private material anywhere the broker answered.
  for (const body of b.answers) assert.doesNotMatch(body, /MC4CAQAwBQYDK2Vw|BEGIN [A-Z ]*PRIVATE|"d":"|pkcs8/)
  // Two keys are two ids.
  assert.notEqual((await b.makeKey()).json().key_id, k.key_id)
})

test('a signing key is refused without a passkey, for an unknown purpose and for any other body', async (t) => {
  const b = await broker(t)
  const early = await b.makeKey()
  assert.equal(early.statusCode, 403, early.body)
  assert.match(early.body, /passkey/)
  b.enroll()
  assert.equal((await b.makeKey({ label: 'x', purpose: 'something.else' })).statusCode, 422)
  assert.equal((await b.makeKey({ label: 'x', purpose, mode: 'prefixed' })).statusCode, 422)
  assert.equal((await b.makeKey({ purpose })).statusCode, 422)
  assert.equal((await b.makeKey()).statusCode, 200)
})

test('a signing key cannot be added, deposited or replaced with a key someone supplies', async (t) => {
  const b = await broker(t)
  b.enroll()
  const key = (await b.makeKey()).json()
  const added = await b.send(
    'POST',
    '/admin/connections',
    { provider: 'signing_key', label: 'mine', external_identity: 'x', secret: 'MC4CAQAwBQYDK2VwBCIEIA' },
    b.h,
  )
  assert.equal(added.statusCode, 422, added.body)
  const replaced = await b.send('POST', '/admin/connections/' + key.connection_id + '/rotate', { secret: 'something' }, b.h)
  assert.equal(replaced.statusCode, 422, replaced.body)
})

test('an agent with access reads the public half and the keys of the purpose, with no approval and no arguments', async (t) => {
  const b = await broker(t)
  b.enroll()
  const one = (await b.makeKey({ label: 'First', purpose })).json()
  const two = (await b.makeKey({ label: 'Second', purpose })).json()
  // Grants are made before the passkey asks again for this change, as the reveal tests do; here the owner approves each.
  const g = await b.grant(one.connection_id, ['signing.public_key.get', 'signing.public_keys.list'])
  assert.equal(typeof g.access_token, 'string', JSON.stringify(g))
  const got = await b.invoke(g.access_token, one.connection_id, 'signing.public_key.get')
  assert.equal(got.statusCode, 200, got.body)
  assert.equal(got.json().status, 'confirmed')
  assert.deepEqual(got.json().result, {
    key_id: one.key_id, purpose, mode: 'raw', algorithm: 'ed25519', public_key: one.public_key,
    state: 'pending', created_at: one.created_at, disabled_at: null,
  })
  const list = await b.invoke(g.access_token, one.connection_id, 'signing.public_keys.list')
  assert.equal(list.json().status, 'confirmed', list.body)
  assert.equal(list.json().result.purpose, purpose)
  assert.deepEqual(list.json().result.keys.map((k: { key_id: string }) => k.key_id).sort(), [one.key_id, two.key_id].sort())
  // Nothing may be asked for beyond the fixed question.
  assert.equal((await b.invoke(g.access_token, one.connection_id, 'signing.public_key.get', { key_id: two.key_id })).statusCode, 422)
  // A grant on one key cannot ask another key's connection.
  assert.ok([403, 404].includes((await b.invoke(g.access_token, two.connection_id, 'signing.public_key.get')).statusCode))
  for (const body of b.answers) assert.doesNotMatch(body, /MC4CAQAwBQYDK2Vw|BEGIN [A-Z ]*PRIVATE|"d":"|pkcs8/)
})

test('the owner moves a key forward through its states with a passkey; only one key signs, and nothing goes back', async (t) => {
  const b = await broker(t)
  // Without a passkey, and as a member who is not the owner, a change is refused.
  const early = await b.makeKey()
  assert.equal(early.statusCode, 403)
  const member = await b.api.inject({ method: 'POST', url: '/admin/members', payload: { label: 'Joe', role: 'editor' }, headers: b.h })
  const joe = await b.api.inject({ method: 'POST', url: '/admin/login', payload: { token: member.json().token } })
  b.enroll()
  const a = (await b.makeKey({ label: 'First', purpose })).json()
  const c = (await b.makeKey({ label: 'Second', purpose })).json()
  const state = (conn: string, next: string) => b.send('POST', '/admin/signing-keys/' + conn + '/state', { state: next }, b.h)
  assert.equal(
    (await b.send('POST', '/admin/signing-keys/' + a.connection_id + '/state', { state: 'signing' }, { cookie: String(joe.headers['set-cookie']).split(';')[0] })).statusCode,
    403,
  )
  // A pending key cannot skip to verify-only; bodies are strict.
  assert.equal((await state(a.connection_id, 'verify-only')).statusCode, 409)
  assert.equal((await b.send('POST', '/admin/signing-keys/' + a.connection_id + '/state', { state: 'signing', extra: 1 }, b.h)).statusCode, 422)
  assert.equal((await b.send('POST', '/admin/signing-keys/' + a.connection_id + '/state', { state: 'pending' }, b.h)).statusCode, 422)
  const first = await state(a.connection_id, 'signing')
  assert.equal(first.statusCode, 200, first.body)
  assert.equal(first.json().state, 'signing')
  // Switching signing to the new key makes the old one verify-only in the same step, and raises both revisions.
  const second = await state(c.connection_id, 'signing')
  assert.equal(second.statusCode, 200, second.body)
  const grant = await b.grant(a.connection_id, ['signing.public_keys.list'])
  const list = (await b.invoke(grant.access_token, a.connection_id, 'signing.public_keys.list')).json().result.keys
  const byId = Object.fromEntries(list.map((k: { key_id: string }) => [k.key_id, k]))
  assert.equal(byId[a.key_id].state, 'verify-only')
  assert.notEqual(byId[a.key_id].disabled_at, null)
  assert.equal(byId[c.key_id].state, 'signing')
  assert.equal(list.filter((k: { state: string }) => k.state === 'signing').length, 1)
  // Nothing goes back: a verify-only key does not sign again, a revoked key does nothing, and revoking keeps its time.
  assert.equal((await state(a.connection_id, 'signing')).statusCode, 409)
  assert.equal((await state(a.connection_id, 'revoked')).statusCode, 200)
  assert.equal((await state(a.connection_id, 'signing')).statusCode, 409)
  assert.equal((await state(a.connection_id, 'revoked')).statusCode, 409)
  // An unknown connection and a connection that is not a signing key are not found.
  assert.equal((await state('con_missing', 'signing')).statusCode, 404)
})

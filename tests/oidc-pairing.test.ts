import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } from 'node:crypto'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'

const origin = 'http://localhost:3000',
  redirect = 'https://app.example.invalid/auth/callback'

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'op-pair-')),
    api = service(dir, origin)
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    api.inject({ method: 'POST', url, payload, headers })
  const login = await post('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') }),
    owner = { cookie: String(login.headers['set-cookie']).split(';')[0], origin }
  const invite = async (body: object = {}) => {
    const made = (await post('/admin/pairings', body, owner)).json()
    const decoded = JSON.parse(Buffer.from(made.token.slice(4), 'base64url').toString())
    return { id: made.id as string, ...(decoded as { iss: string; pid: string; t: string }) }
  }
  const keys = generateKeyPairSync('x25519'),
    publicKey = keys.publicKey.export({ format: 'jwk' }).x as string
  const claim = (i: { pid: string; t: string }, extra: object = {}) =>
    post('/oidc/pair/claim', { pid: i.pid, t: i.t, app_name: 'Inbox', redirect_uri: redirect, client_type: 'server', public_key: publicKey, ...extra })
  const state = (id: string) => api.inject({ url: '/admin/pairings/' + id, headers: owner })
  const finalize = (i: { pid: string; t: string }) => post('/oidc/pair/finalize', { pid: i.pid, t: i.t })
  return { api, dir, post, owner, invite, claim, state, finalize, keys, publicKey }
}

test('one token and one matching code give the application a client only it can read, which signs in', async (t) => {
  const { api, post, owner, invite, claim, state, finalize, keys, publicKey } = await setup(t)
  const i = await invite()
  assert.equal(i.iss, origin)
  assert.equal((await state(i.id)).json().state, 'invited')
  const claimed = (await claim(i)).json()
  assert.equal(
    claimed.code,
    createHash('sha256').update(['op-app-handshake/v1', i.pid, redirect, publicKey].join('\n')).digest('hex').slice(0, 6),
  )
  assert.equal((await claim(i)).json().code, claimed.code, 'the same claim again')
  assert.equal((await finalize(i)).statusCode, 202)
  const seen = (await state(i.id)).json()
  assert.deepEqual([seen.state, seen.app_name, seen.redirect_uri, seen.code], ['claimed', 'Inbox', redirect, claimed.code])
  assert.equal((await post('/admin/pairings/' + i.id + '/approve', { code: '000000' === claimed.code ? '111111' : '000000' }, owner)).statusCode, 409)
  assert.equal((await post('/admin/pairings/' + i.id + '/approve', { code: claimed.code }, owner)).statusCode, 200)
  const got = (await finalize(i)).json()
  assert.equal(got.issuer, origin)
  const sealed = got.client_secret_sealed
  const shared = diffieHellman({ privateKey: keys.privateKey, publicKey: createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: sealed.epk }, format: 'jwk' }) })
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(hkdfSync('sha256', shared, i.pid, 'op-app-handshake/v1 client_secret', 32)), Buffer.from(sealed.iv, 'base64url'))
  decipher.setAAD(Buffer.from(got.client_id))
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64url'))
  const secret = Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, 'base64url')), decipher.final()]).toString()
  assert.equal((await finalize(i)).statusCode, 401, 'collected once')
  // The client works with that secret and no other.
  const exchange = (password: string) =>
    api.inject({
      method: 'POST',
      url: '/oidc/token',
      payload: 'grant_type=authorization_code&code=x',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: 'Basic ' + Buffer.from(got.client_id + ':' + password).toString('base64'),
      },
    })
  assert.equal((await exchange(secret)).json().error, 'invalid_grant')
  assert.equal((await exchange('y'.repeat(43))).json().error, 'invalid_client')
  const listed = (await api.inject({ url: '/admin/apps', headers: owner })).json()
  assert.deepEqual([listed[0].label, listed[0].audience, listed[0].oidc, listed[0].active], ['Inbox', 'app.example.invalid', 'server', 1])
})

test('an invite is claimed once, only with its secret, and only for an address it allows', async (t) => {
  const { invite, claim, finalize, state } = await setup(t)
  const i = await invite()
  assert.equal((await claim({ pid: i.pid, t: 'z'.repeat(43) })).statusCode, 401)
  assert.equal((await finalize(i)).statusCode, 401, 'nothing to collect before a claim')
  for (const redirect_uri of ['http://127.0.0.1:9/cb', 'http://app.example.invalid/cb', redirect + '?a=1'])
    assert.equal((await claim(i, { redirect_uri })).statusCode, 422, redirect_uri)
  assert.equal((await state(i.id)).json().state, 'invited')
  assert.equal((await claim(i)).statusCode, 200)
  assert.equal((await claim(i, { redirect_uri: 'https://other.example.invalid/cb' })).statusCode, 409)
  const local = await invite({ local: true })
  assert.equal((await claim(local, { redirect_uri: 'http://127.0.0.1:9/cb', client_type: 'native' })).statusCode, 200)
})

test('an invite ends after ten minutes, and only the owner makes or approves one', async (t) => {
  const { post, owner, invite, claim, state } = await setup(t)
  const i = await invite()
  const late = Date.now() + 600001
  const clock = t.mock.method(Date, 'now', () => late)
  assert.equal((await claim(i)).statusCode, 401)
  clock.mock.restore()
  const member = await post('/admin/members', { label: 'Sam', role: 'editor' }, owner)
  const login = await post('/admin/login', { token: member.json().token })
  const sam = { cookie: String(login.headers['set-cookie']).split(';')[0], origin }
  assert.equal((await post('/admin/pairings', {}, sam)).statusCode, 403)
  assert.equal((await post('/admin/pairings/' + i.id + '/approve', { code: 'abcdef' }, sam)).statusCode, 403)
  assert.equal((await post('/admin/pairings', {})).statusCode, 401)
  assert.equal((await state(i.id)).statusCode, 200)
})

test('a collection that fails part way leaves the invite and the client as they were', async (t) => {
  const { dir, post, owner, invite, claim, state, finalize } = await setup(t)
  const i = await invite()
  const { code } = (await claim(i)).json()
  assert.equal((await post('/admin/pairings/' + i.id + '/approve', { code }, owner)).statusCode, 200)
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(() => db.close())
  const stored = () => db.prepare('SELECT secret_hash FROM oidc_clients').get()!.secret_hash
  const before = stored()
  db.exec("CREATE TRIGGER fail_collect BEFORE UPDATE ON oidc_clients BEGIN SELECT RAISE(ABORT, 'no'); END")
  assert.equal((await finalize(i)).statusCode, 500)
  assert.equal(stored(), before)
  assert.equal((await state(i.id)).json().state, 'approved')
  db.exec('DROP TRIGGER fail_collect')
  const got = await finalize(i)
  assert.equal(got.statusCode, 200)
  assert.equal(got.headers.pragma, 'no-cache')
  assert.notEqual(stored(), before)
})

test('a key the secret cannot be sealed to is refused, and the invite can still be claimed', async (t) => {
  const { invite, claim, state } = await setup(t)
  const i = await invite()
  const refused = await claim(i, { public_key: 'A'.repeat(43) })
  assert.equal(refused.statusCode, 400)
  assert.equal(refused.json().error, 'invalid_request')
  assert.equal((await state(i.id)).json().state, 'invited')
  assert.equal((await claim(i)).statusCode, 200)
})

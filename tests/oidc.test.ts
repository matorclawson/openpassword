import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalJWKSet, jwtVerify } from 'jose'
import { service } from '../server/service.ts'

const origin = 'http://localhost:3000',
  callback = 'https://app.example.invalid/callback',
  verifier = 'v'.repeat(43),
  challenge = createHash('sha256').update(verifier).digest('base64url')

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'op-oidc-')),
    api = service(dir, origin)
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    api.inject({ method: 'POST', url, payload, headers })
  const login = await post('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') }),
    owner = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const register = async (oidc: object, at = callback) => {
    const made = await post(
      '/admin/apps',
      { label: 'Inbox', callback: at, audience: 'app.example.invalid', days: 1, oidc },
      owner,
    )
    if (made.statusCode === 200) await post('/admin/apps/' + made.json().id, { active: true }, owner)
    const body = made.json() as { id: string; client_secret?: string }
    return { ...body, http: made.statusCode }
  }
  const authorize = (client: string, extra: Record<string, string> = {}) =>
    api.inject({
      url:
        '/oidc/authorize?' +
        new URLSearchParams({
          response_type: 'code',
          client_id: client,
          redirect_uri: callback,
          scope: 'openid profile',
          state: 'st',
          nonce: 'no',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          ...extra,
        }),
    })
  // Signs in as `who` and returns where the confirmation sends the browser.
  const consent = async (client: string, who: Record<string, string>, extra: Record<string, string> = {}) => {
    const jump = new URL(String((await authorize(client, extra)).headers.location))
    const page = await api.inject({ url: jump.pathname + jump.search, headers: who })
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.body)![1]
    const done = await post('/oidc/confirm', { csrf, attempt: jump.searchParams.get('attempt') }, { ...who, origin })
    return new URL(String(done.headers.location))
  }
  const exchange = (body: Record<string, string>, headers: Record<string, string> = {}) =>
    api.inject({
      method: 'POST',
      url: '/oidc/token',
      payload: new URLSearchParams(body).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    })
  const userinfo = (token: string) => api.inject({ url: '/oidc/userinfo', headers: { authorization: 'Bearer ' + token } })
  return { api, dir, post, owner, register, authorize, consent, exchange, userinfo }
}
const basic = (id: string, secret: string) => ({ authorization: 'Basic ' + Buffer.from(id + ':' + secret).toString('base64') })
const grant = (code: string, extra: Record<string, string> = {}) => ({
  grant_type: 'authorization_code',
  code,
  redirect_uri: callback,
  code_verifier: verifier,
  ...extra,
})

test('a server application signs the owner in, with a token any client can verify', async (t) => {
  const { api, register, consent, exchange, userinfo, post, owner } = await setup(t)
  const app = await register({ client: 'server' })
  assert.ok(app.client_secret)
  const found = (await api.inject({ url: '/.well-known/openid-configuration' })).json()
  assert.equal(found.issuer, origin)
  assert.deepEqual(found.code_challenge_methods_supported, ['S256'])
  const back = await consent(app.id, owner)
  assert.equal(back.origin + back.pathname, callback)
  assert.equal(back.searchParams.get('state'), 'st')
  assert.equal(back.searchParams.get('iss'), origin)
  const code = back.searchParams.get('code')!
  for (const headers of [{}, basic(app.id, 'x'.repeat(43))])
    assert.equal((await exchange(grant(code, { client_id: app.id }), headers)).statusCode, 401)
  assert.equal((await exchange(grant(code, { code_verifier: 'w'.repeat(43) }), basic(app.id, app.client_secret!))).statusCode, 400)
  const issued = (await exchange(grant(code), basic(app.id, app.client_secret!))).json()
  const keys = createLocalJWKSet((await api.inject({ url: '/oidc/jwks' })).json())
  const { payload } = await jwtVerify(issued.id_token, keys, { issuer: origin, audience: app.id, algorithms: ['RS256'] })
  assert.equal(payload.nonce, 'no')
  assert.equal(payload.role, 'owner')
  assert.equal(payload.exp! - payload.iat!, 600)
  assert.equal((await userinfo(issued.access_token)).json().sub, payload.sub)
  // The same person is the same subject the next time.
  const again = (await exchange(grant((await consent(app.id, owner)).searchParams.get('code')!), basic(app.id, app.client_secret!))).json()
  assert.equal(JSON.parse(Buffer.from(again.id_token.split('.')[1], 'base64url').toString()).sub, payload.sub)
  // A code used twice withdraws what it gave.
  assert.equal((await exchange(grant(code), basic(app.id, app.client_secret!))).statusCode, 400)
  assert.equal((await userinfo(issued.access_token)).statusCode, 401)
  // Signing out ends the rest.
  await post('/admin/logout', {}, { ...owner, origin })
  assert.equal((await userinfo(again.access_token)).statusCode, 401)
})

test('a native application uses PKCE alone, and suspending it or removing the member ends access', async (t) => {
  const { api, register, consent, exchange, userinfo, post, owner } = await setup(t)
  const app = await register({ client: 'native' })
  assert.equal(app.client_secret, undefined)
  const invite = await post('/admin/members', { label: 'Sam', role: 'viewer' }, owner)
  const login = await post('/admin/login', { token: invite.json().token })
  const sam = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const code = (await consent(app.id, sam)).searchParams.get('code')!
  assert.equal((await exchange(grant(code, { client_id: app.id, client_secret: 'x'.repeat(43) }))).statusCode, 401)
  const issued = (await exchange(grant(code, { client_id: app.id }))).json()
  const who = (await userinfo(issued.access_token)).json()
  assert.equal(who.preferred_username, 'Sam')
  assert.equal(who.role, 'viewer')
  await post('/admin/apps/' + app.id, { active: false }, owner)
  assert.equal((await userinfo(issued.access_token)).statusCode, 401)
  await post('/admin/apps/' + app.id, { active: true }, owner)
  assert.equal((await userinfo(issued.access_token)).statusCode, 401, 'what was issued before stays ended')
  const fresh = (await exchange(grant((await consent(app.id, sam)).searchParams.get('code')!, { client_id: app.id }))).json()
  assert.equal((await userinfo(fresh.access_token)).statusCode, 200)
  const unused = (await consent(app.id, sam)).searchParams.get('code')!
  const gone = await api.inject({ method: 'DELETE', url: '/admin/members/' + invite.json().member_id, headers: { ...owner, origin } })
  assert.ok(gone.statusCode < 300, gone.body)
  assert.equal((await userinfo(fresh.access_token)).statusCode, 401)
  assert.equal((await exchange(grant(unused, { client_id: app.id }))).statusCode, 400)
})

test('a code presented again withdraws what it gave, however late and whatever comes with it', async (t) => {
  const { register, consent, exchange, userinfo, owner } = await setup(t)
  const app = await register({ client: 'native' })
  const late = Date.now() + 120000
  const others: Record<string, string>[] = [{}, { code_verifier: 'w'.repeat(43) }, { redirect_uri: 'https://other.example.invalid/' }]
  for (const again of others) {
    const code = (await consent(app.id, owner)).searchParams.get('code')!
    const issued = (await exchange(grant(code, { client_id: app.id }))).json()
    assert.equal((await userinfo(issued.access_token)).statusCode, 200)
    const clock = t.mock.method(Date, 'now', () => late)
    assert.equal((await exchange(grant(code, { client_id: app.id, ...again }))).statusCode, 400)
    clock.mock.restore()
    assert.equal((await userinfo(issued.access_token)).statusCode, 401)
  }
})

test('client authentication is one method, well formed, and only for a client that has a secret', async (t) => {
  const { api, register, exchange } = await setup(t)
  const server = await register({ client: 'server' }),
    native = await register({ client: 'native' })
  const secret = server.client_secret!
  for (const [body, headers] of [
    [{ client_secret: secret }, basic(server.id, secret)],
    [{ client_id: native.id }, basic(server.id, secret)],
    [{ client_id: server.id, client_secret: secret }, { authorization: 'Bearer x' }],
    [{}, basic(native.id, '')],
  ] as [Record<string, string>, Record<string, string>][])
    assert.equal((await exchange(grant('x', body), headers)).statusCode, 401)
  for (const payload of [{ client_id: { a: 1 } }, { client_id: server.id, client_secret: ['x'] }, { grant_type: 1 }]) {
    const odd = await api.inject({ method: 'POST', url: '/oidc/token', payload })
    assert.equal(odd.statusCode, 400)
    assert.equal(odd.json().error, 'invalid_request')
  }
})

test('a session in another workspace is not asked to confirm', async (t) => {
  const { api, post, owner, register, authorize } = await setup(t)
  const app = await register({ client: 'server' })
  const jump = new URL(String((await authorize(app.id)).headers.location))
  const other = await post('/admin/workspaces', { label: 'Other' }, { ...owner, origin })
  assert.equal(other.statusCode, 200, other.body)
  const moved = await post('/admin/switch', { id: other.json().id }, { ...owner, origin })
  assert.equal(moved.statusCode, 200, moved.body)
  const page = await api.inject({ url: jump.pathname + jump.search, headers: owner })
  assert.equal(page.statusCode, 403)
  assert.match(page.body, /Another workspace/)
})

test('requests that cannot be trusted are answered without sending the browser anywhere', async (t) => {
  const { api, register, authorize } = await setup(t)
  const app = await register({ client: 'server' })
  for (const extra of [{ redirect_uri: 'https://other.example.invalid/' }, { client_id: 'app_unknown' }] as Record<string, string>[]) {
    const refused = await authorize(app.id, extra)
    assert.equal(refused.statusCode, 400)
    assert.equal(refused.headers.location, undefined)
  }
  for (const [extra, error] of [
    [{ code_challenge_method: 'plain' }, 'invalid_request'],
    [{ response_type: 'token' }, 'unsupported_response_type'],
    [{ scope: 'profile' }, 'invalid_scope'],
    [{ prompt: 'none' }, 'interaction_required'],
  ] as const) {
    const back = new URL(String((await authorize(app.id, extra)).headers.location))
    assert.equal(back.searchParams.get('error'), error)
    assert.equal(back.searchParams.get('state'), 'st')
  }
  const jump = new URL(String((await authorize(app.id)).headers.location))
  const signedOut = await api.inject({ url: jump.pathname + jump.search })
  assert.equal(signedOut.statusCode, 401)
  assert.match(signedOut.body, /Sign in first/)
})

test('only an application marked local may use an address on the own computer', async (t) => {
  const { register } = await setup(t)
  const local = 'http://127.0.0.1:8765/callback'
  assert.equal((await register({ client: 'native' }, local)).http, 422)
  assert.equal((await register({ client: 'native', local: true }, local)).http, 200)
  assert.equal((await register({ client: 'native', local: true }, 'http://example.invalid/callback')).http, 422)
})

test('a request for a fresher sign-in than there is gets an error, and the token says when the person signed in', async (t) => {
  const { register, authorize, consent, exchange, owner, api, dir } = await setup(t)
  const app = await register({ client: 'server' })
  const refused = async (extra: Record<string, string>) =>
    new URL(String((await authorize(app.id, extra)).headers.location)).searchParams.get('error')
  assert.equal(await refused({ prompt: 'login' }), 'login_required')
  assert.equal(await refused({ max_age: '0' }), 'login_required')
  for (const bad of ['soon', '', '-1', '1.5']) assert.equal(await refused({ max_age: bad }), 'invalid_request', bad)
  for (const name of ['max_age', 'prompt']) {
    const url =
      '/oidc/authorize?' +
      new URLSearchParams({ response_type: 'code', client_id: app.id, redirect_uri: callback, scope: 'openid', state: 'st', code_challenge: challenge, code_challenge_method: 'S256' }) +
      '&' + name + '=1&' + name + '=1'
    assert.equal(new URL(String((await api.inject({ url })).headers.location)).searchParams.get('error'), 'invalid_request', name)
  }

  const before = Math.floor(Date.now() / 1000)
  const code = (await consent(app.id, owner, { max_age: '3600' })).searchParams.get('code')!
  const answer = await exchange(grant(code), basic(app.id, app.client_secret!))
  assert.equal(answer.headers.pragma, 'no-cache')
  assert.equal(answer.headers['cache-control'], 'no-store')
  const claims = JSON.parse(Buffer.from(answer.json().id_token.split('.')[1], 'base64url').toString())
  assert.ok(claims.auth_time <= before && claims.auth_time > before - 60, 'auth_time is when the owner signed in')

  await new Promise((ok) => setTimeout(ok, 2100))
  const jump = new URL(String((await authorize(app.id, { max_age: '1' })).headers.location))
  const page = await api.inject({ url: jump.pathname + jump.search, headers: owner })
  assert.equal(new URL(String(page.headers.location)).searchParams.get('error'), 'login_required')

  // A sign-in recorded ahead of the clock is not a fresh one.
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  db.prepare('UPDATE oidc_signins SET at=?').run(Math.floor(Date.now() / 1000) + 3600)
  db.close()
  const early = new URL(String((await authorize(app.id, { max_age: '3600' })).headers.location))
  const refusal = await api.inject({ url: early.pathname + early.search, headers: owner })
  assert.equal(new URL(String(refusal.headers.location)).searchParams.get('error'), 'login_required')
})

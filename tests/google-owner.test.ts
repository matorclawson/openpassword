import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { service } from '../server/service.ts'
import { acceptableClientFile, foldAddress, googleOwner } from '../server/google-owner.ts'

const origin = 'https://vault.example.com'
const address = 'owner@example.com'
const clientId = 'deployment.apps.example.com'
const clientSecret = 'deployment-secret-fixture'
const keys = await generateKeyPair('RS256')
const otherKeys = await generateKeyPair('RS256')
const jwk = { ...(await exportJWK(keys.publicKey)), alg: 'RS256', kid: 'test' }

type Person = {
  sub?: string
  email?: string
  verified?: unknown
  audience?: string | string[]
  issuer?: string
  nonce?: string
  expires?: number
  azp?: string
  key?: typeof keys.privateKey
}

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'op-google-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function clientFile(dir: string, content?: string, mode = 0o600) {
  const path = join(dir, 'google-client.json')
  writeFileSync(path, content ?? JSON.stringify({ client_id: clientId, client_secret: clientSecret }))
  chmodSync(path, mode)
  return path
}

// A broker with a stand-in for Google. The code returned by the stand-in names the person who signed in.
// `keep` leaves the directory for a later broker on the same vault to remove.
function broker(t: TestContext, options: { configured?: boolean; dir?: string; keep?: boolean } = {}) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'op-google-'))
  const vault = join(dir, 'vault')
  const people = new Map<string, Person & { sent: string }>()
  const exchanges: URLSearchParams[] = []
  let serial = 0
  const transport: typeof fetch = async (url, init) => {
    if (String(url) === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] })
    if (String(url) === 'https://openidconnect.googleapis.com/v1/userinfo')
      return Response.json({ sub: 'userinfo-subject' })
    assert.equal(String(url), 'https://oauth2.googleapis.com/token')
    const body = new URLSearchParams(String(init?.body))
    exchanges.push(body)
    const person = people.get(body.get('code')!)
    if (!person) return Response.json({ access_token: 'fixture' })
    const jwt = await new SignJWT({
      nonce: person.nonce ?? person.sent,
      email: person.email ?? address,
      email_verified: 'verified' in person ? person.verified : true,
      ...(person.azp ? { azp: person.azp } : {}),
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setSubject(person.sub ?? 'google-owner')
      .setIssuer(person.issuer ?? 'https://accounts.google.com')
      .setAudience(person.audience ?? clientId)
      .setIssuedAt()
      .setExpirationTime(person.expires ?? Math.floor(Date.now() / 1000) + 300)
      .sign(person.key ?? keys.privateKey)
    return Response.json({ access_token: 'fixture', id_token: jwt })
  }
  const configured = options.configured ?? true
  const api = service(vault, origin, transport, false, false, {
    googleOwner: configured
      ? { clientFile: clientFile(dir), email: address }
      : { clientFile: undefined, email: undefined },
  })
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await api.close()
  }
  t.after(async () => {
    await close()
    if (!options.keep) rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, cookie = '') =>
    api.inject({ method: 'POST', url, payload, headers: { cookie, origin } })
  const get = (url: string, cookie = '') => api.inject({ url, headers: { cookie } })
  const remove = (url: string, cookie: string) =>
    api.inject({ method: 'DELETE', url, headers: { cookie, origin } })
  // Starts a sign-in and returns what is needed to come back from Google as the given person.
  async function begin(person: Person, session = '') {
    const start = await post('/auth/google/start', { link: !!session }, session)
    assert.equal(start.statusCode, 200, start.body)
    const url = new URL(start.json().url)
    const code = 'code-' + ++serial
    people.set(code, { ...person, sent: url.searchParams.get('nonce') ?? '' })
    const cookie = [String(start.headers['set-cookie']).split(';')[0], session].filter(Boolean).join('; ')
    const path = '/auth/google/callback?code=' + code + '&state=' + url.searchParams.get('state')
    return { url, cookie, path, finish: () => get(path, cookie) }
  }
  const signIn = async (person: Person, session = '') => (await begin(person, session)).finish()
  function rows(sql: string) {
    const db = new DatabaseSync(join(vault, 'vault.sqlite'))
    try {
      return db.prepare(sql).all().map((row) => ({ ...row }))
    } finally {
      db.close()
    }
  }
  const events = () => rows("SELECT action,subject FROM events WHERE action LIKE '%Google%' ORDER BY id")
  const operatorToken = () => readFileSync(join(vault, 'operator.token'), 'utf8')
  return { api, dir, vault, post, get, remove, begin, signIn, rows, events, exchanges, close, operatorToken }
}
const sessionOf = (response: { headers: Record<string, unknown> }) =>
  String(response.headers['set-cookie']).match(/op_session=[A-Za-z0-9_-]+/)?.[0]
function admitted(response: { headers: Record<string, unknown> }, location: string) {
  assert.equal(response.headers.location, location)
  const session = sessionOf(response)
  assert.ok(session)
  return session
}
function turnedAway(response: { headers: Record<string, unknown> }) {
  assert.equal(response.headers.location, '/?signin=failed')
  assert.equal(sessionOf(response), undefined)
}
function untouched(b: ReturnType<typeof broker>) {
  assert.deepEqual(b.rows('SELECT * FROM console_owner'), [])
  assert.deepEqual(b.rows('SELECT * FROM profile_identity'), [])
  assert.deepEqual(b.rows('SELECT * FROM owner_google_pin'), [])
  assert.deepEqual(b.rows('SELECT * FROM sessions'), [])
}

test('a new installation is owned by the configured address in one step', async (t) => {
  const b = broker(t)
  assert.deepEqual((await b.get('/auth/status')).json(), {
    setup: true,
    origin,
    providers: ['google'],
    google_owner: true,
  })
  const attempt = await b.begin({ email: 'Owner@Example.COM' })
  assert.equal(attempt.url.searchParams.get('client_id'), clientId)
  assert.equal(attempt.url.searchParams.get('scope'), 'openid email')
  assert.equal(attempt.url.searchParams.get('redirect_uri'), origin + '/api/auth/google/callback')
  assert.equal(attempt.url.searchParams.get('code_challenge_method'), 'S256')
  assert.ok(attempt.url.searchParams.get('nonce'))
  const owner = admitted(await attempt.finish(), '/team')
  assert.equal(b.exchanges[0].get('client_secret'), clientSecret)
  const verifier = b.exchanges[0].get('code_verifier')!
  assert.ok(verifier)
  assert.ok(!attempt.url.href.includes(verifier))
  assert.equal((await b.get('/auth/status')).json().setup, false)
  const profile = (await b.get('/profile', owner)).json()
  assert.equal(profile.role, 'owner')
  assert.equal(profile.username, undefined)
  assert.deepEqual(profile.providers, [{ provider: 'google', linked: 1 }])
  assert.deepEqual(b.events(), [{ action: 'Owner claimed with Google', subject: 'owner' }])
  assert.deepEqual(b.rows('SELECT * FROM signin_apps'), [])
  // The same attempt cannot be used twice, and the setup code has nothing left to create.
  turnedAway(await attempt.finish())
  assert.equal(b.exchanges.length, 1)
  assert.equal(
    (await b.post('/auth/setup', { username: 'late', password: 'fixture-password-42', token: b.operatorToken() }))
      .statusCode,
    409,
  )
  assert.equal((await b.post('/admin/login', { token: b.operatorToken() })).statusCode, 401)
  admitted(await b.signIn({}), '/')
  admitted(await b.signIn({ issuer: 'accounts.google.com' }), '/')
  assert.equal(b.events().length, 1)
})

test('refused sign-ins create nothing on a new installation', async (t) => {
  const b = broker(t)
  const cases: [string, Person, string][] = [
    ['another address', { email: 'other@example.com' }, 'unlinked account'],
    ['a dot variant', { email: 'ow.ner@example.com' }, 'unlinked account'],
    ['a plus variant', { email: 'owner+vault@example.com' }, 'unlinked account'],
    ['an unverified address', { verified: false }, 'unverified address'],
    ['a verification given as text', { verified: 'true' }, 'unverified address'],
    ['another audience', { audience: 'someone-else' }, 'token not verified'],
    ['a second audience', { audience: [clientId, 'someone-else'] }, 'token not verified'],
    ['another authorized party', { azp: 'someone-else' }, 'token not verified'],
    ['another issuer', { issuer: 'https://accounts.example.com' }, 'token not verified'],
    ['another nonce', { nonce: 'stale' }, 'token not verified'],
    ['an expired token', { expires: Math.floor(Date.now() / 1000) - 60 }, 'token not verified'],
    ['another signing key', { key: otherKeys.privateKey }, 'token not verified'],
    ['an empty subject', { sub: '' }, 'token not verified'],
  ]
  for (const [label, person, reason] of cases) {
    const before = b.events().length
    const response = await b.signIn(person)
    assert.equal(response.headers.location, '/?signin=failed', label)
    assert.equal(sessionOf(response), undefined, label)
    assert.deepEqual(b.events().slice(before), [{ action: 'Google sign-in refused · ' + reason, subject: 'google' }], label)
  }
  // Refusals keep no address and no token.
  assert.ok(!JSON.stringify(b.rows('SELECT * FROM events')).includes('@'))
  untouched(b)
  // Without the browser that started it, and then again after that browser used it.
  const attempt = await b.begin({ email: 'other@example.com' })
  const exchanged = b.exchanges.length
  turnedAway(await b.api.inject(attempt.path))
  turnedAway(await b.get(attempt.path, 'op_signin=forged'))
  assert.equal(b.exchanges.length, exchanged)
  turnedAway(await attempt.finish())
  turnedAway(await attempt.finish())
  assert.equal(b.exchanges.length, exchanged + 1)
  untouched(b)
  assert.equal((await b.get('/auth/status')).json().setup, true)
})

test('starting a sign-in keeps the origin rules and the request limit', async (t) => {
  const b = broker(t)
  const start = (headers: Record<string, string>) =>
    b.api.inject({ method: 'POST', url: '/auth/google/start', payload: { link: false }, headers })
  assert.equal((await start({ origin: 'https://elsewhere.example.com' })).statusCode, 403)
  assert.equal((await start({ origin, 'sec-fetch-site': 'cross-site' })).statusCode, 403)
  assert.equal((await b.post('/auth/google/start', { link: true })).statusCode, 401)
  assert.equal((await b.post('/auth/github/start', { link: false })).statusCode, 404)
  let last = 200
  for (let i = 0; i < 61; i++) last = (await start({ origin })).statusCode
  assert.equal(last, 429)
})

test('an existing owner is linked by the configured address and keeps everything', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-google-'))
  const before = broker(t, { configured: false, dir, keep: true })
  const credentials = { username: 'first', password: 'fixture-password-42' }
  const created = await before.post('/auth/setup', { ...credentials, token: before.operatorToken() })
  const password = sessionOf(created)!
  const connection = (
    await before.post(
      '/admin/connections',
      { provider: 'x', label: 'News', external_identity: 'example', secret: 'test-secret-example' },
      password,
    )
  ).json().connection_id
  const grant = await before.post(
    '/admin/grants',
    { label: 'CLI', connection_id: connection, operations: ['x.publish'], hours: 2, enrollment: true },
    password,
  )
  assert.equal(grant.statusCode, 200, grant.body)
  // A Google app typed into the console earlier.
  assert.equal(
    (await before.post('/admin/authentication/google', { client: 'console-client', secret: 'console-secret' }, password))
      .statusCode,
    200,
  )
  const saved = before.rows('SELECT * FROM signin_apps')
  const kept = () => [
    before.rows('SELECT * FROM connections'),
    before.rows('SELECT * FROM grants'),
    before.rows('SELECT * FROM profile_password'),
  ]
  const state = kept()
  await before.close()

  const b = broker(t, { dir })
  assert.deepEqual((await b.get('/auth/status')).json(), {
    setup: false,
    origin,
    providers: ['google'],
    google_owner: true,
  })
  const attempt = await b.begin({})
  assert.equal(attempt.url.searchParams.get('client_id'), clientId)
  const owner = admitted(await attempt.finish(), '/')
  assert.equal(b.exchanges[0].get('client_secret'), clientSecret)
  assert.deepEqual(kept(), state)
  assert.deepEqual(b.rows('SELECT * FROM signin_apps'), saved)
  assert.equal((await b.get('/profile', password)).statusCode, 200)
  assert.equal((await b.post('/auth/password', credentials)).statusCode, 200)
  assert.deepEqual(b.events(), [{ action: 'Owner Google account linked', subject: 'owner' }])

  // The console shows the deployment's client and can neither change nor remove it.
  const apps = (await b.get('/admin/authentication', owner)).json()
  const google = apps.find((a: { provider: string }) => a.provider === 'google')
  assert.equal(google.client, clientId)
  assert.equal(google.managed, true)
  assert.equal(google.linked, true)
  assert.ok(!JSON.stringify(apps).includes(clientSecret))
  assert.equal(
    (await b.post('/admin/authentication/google', { client: 'typed', secret: 'typed' }, owner)).statusCode,
    409,
  )
  assert.equal((await b.remove('/admin/authentication/google', owner)).statusCode, 409)
  assert.deepEqual(b.rows('SELECT * FROM signin_apps'), saved)

  // The same address under another Google account.
  turnedAway(await b.signIn({ sub: 'reissued' }))
  assert.deepEqual(b.events().at(-1), {
    action: 'Google sign-in refused · another account for the owner address',
    subject: 'owner',
  })
  // Unlinking does not hand the address to another account; the same account links again.
  assert.equal((await b.remove('/profile/google', owner)).statusCode, 200)
  turnedAway(await b.signIn({ sub: 'reissued' }))
  assert.deepEqual(b.rows('SELECT * FROM profile_identity'), [])
  admitted(await b.signIn({}), '/')
  assert.deepEqual(b.rows('SELECT * FROM profile_identity'), [
    { id: 'owner', provider: 'google', subject: 'google-owner' },
  ])
  // The linked account stays admitted by its subject when its address changes.
  admitted(await b.signIn({ email: 'renamed@example.com' }), '/')
  // The owner can choose another account from a signed-in session; the first one is then refused.
  assert.equal((await b.remove('/profile/google', owner)).statusCode, 200)
  assert.equal((await b.signIn({ sub: 'chosen' }, owner)).headers.location, '/?signin=linked')
  admitted(await b.signIn({ sub: 'chosen' }), '/')
  turnedAway(await b.signIn({}))
})

test('the owner address never reaches a member profile', async (t) => {
  const b = broker(t)
  const owner = admitted(await b.signIn({}), '/team')
  const invite = await b.post('/admin/members', { label: 'Reader', role: 'viewer' }, owner)
  const member = sessionOf(await b.post('/admin/login', { token: invite.json().token }))!
  turnedAway(await b.signIn({}, member))
  turnedAway(await b.signIn({ sub: 'second' }, member))
  assert.equal(b.rows('SELECT * FROM profile_identity').length, 1)
  const own: Person = { sub: 'reader', email: 'reader@example.com' }
  assert.equal((await b.signIn(own, member)).headers.location, '/?signin=linked')
  const again = admitted(await b.signIn(own), '/')
  assert.equal((await b.get('/profile', again)).json().role, 'viewer')
  // A member's account that now carries the owner address is refused, as member and as owner.
  turnedAway(await b.signIn({ sub: 'reader' }))
  assert.deepEqual(b.events().at(-1), {
    action: 'Google sign-in refused · owner address on a member profile',
    subject: 'owner',
  })
  assert.equal(b.rows("SELECT * FROM profile_identity WHERE id='owner'").length, 1)
})

test('a member account carrying the owner address cannot claim a new installation', async (t) => {
  const b = broker(t)
  const legacy = sessionOf(await b.post('/admin/login', { token: b.operatorToken() }))!
  const invite = await b.post('/admin/members', { label: 'Early', role: 'editor' }, legacy)
  const member = sessionOf(await b.post('/admin/login', { token: invite.json().token }))!
  assert.equal(
    (await b.signIn({ email: 'early@example.com' }, member)).headers.location,
    '/?signin=linked',
  )
  turnedAway(await b.signIn({}))
  assert.deepEqual(b.rows('SELECT * FROM console_owner'), [])
  assert.equal((await b.get('/profile', legacy)).statusCode, 200)
})

test('a claim that races another way of creating the owner leaves one owner', async (t) => {
  const b = broker(t)
  const attempt = await b.begin({})
  const code = await b.post('/auth/setup', {
    username: 'first',
    password: 'fixture-password-42',
    token: b.operatorToken(),
  })
  assert.equal(code.statusCode, 200)
  admitted(await attempt.finish(), '/')
  assert.equal(b.rows('SELECT * FROM console_owner').length, 1)
  assert.equal((await b.get('/profile', sessionOf(code)!)).json().username, 'first')
  assert.deepEqual(b.events(), [{ action: 'Owner Google account linked', subject: 'owner' }])

  const c = broker(t)
  const two = [await c.begin({ sub: 'one' }), await c.begin({ sub: 'two' })]
  const results = await Promise.all(two.map((a) => a.finish()))
  assert.deepEqual(results.map((r) => r.headers.location).sort(), ['/?signin=failed', '/team'])
  assert.equal(c.rows('SELECT * FROM console_owner').length, 1)
  assert.equal(c.rows('SELECT * FROM profile_identity').length, 1)
})

test('a console Google app cannot be supplied with a setup code when the deployment provides one', async (t) => {
  const b = broker(t)
  const token = b.operatorToken()
  const typed = await b.post('/auth/google/start', {
    link: false,
    setup: { token, client: 'typed', secret: 'typed' },
  })
  assert.equal(typed.statusCode, 409)
  assert.deepEqual(b.rows('SELECT * FROM signin_apps'), [])
  assert.equal(
    (await b.post('/auth/setup', { username: 'first', password: 'fixture-password-42', token })).statusCode,
    200,
  )
})

test('without the settings Google sign-in is as before', async (t) => {
  const b = broker(t, { configured: false })
  assert.deepEqual((await b.get('/auth/status')).json(), { setup: true, origin, providers: [] })
  assert.equal((await b.post('/auth/google/start', { link: false })).statusCode, 404)
  assert.deepEqual(b.rows("SELECT name FROM sqlite_master WHERE name='owner_google_pin'"), [])
  const attempt = await b.post('/auth/google/start', {
    link: false,
    setup: { token: b.operatorToken(), client: 'typed', secret: 'typed' },
  })
  const url = new URL(attempt.json().url)
  assert.equal(url.searchParams.get('scope'), 'openid')
  assert.equal(url.searchParams.get('nonce'), null)
  const done = await b.get(
    '/auth/google/callback?code=plain&state=' + url.searchParams.get('state'),
    String(attempt.headers['set-cookie']).split(';')[0],
  )
  const owner = admitted(done, '/team')
  const apps = (await b.get('/admin/authentication', owner)).json()
  assert.ok(apps.every((a: object) => !('managed' in a)))
})

test('unsound settings stop the broker before it opens a vault', (t) => {
  const dir = directory(t)
  const good = clientFile(dir)
  const refusedWith = (clientPath: string | undefined, email: string | undefined, message: RegExp) => {
    const vault = join(dir, 'vault')
    assert.throws(
      () => service(vault, origin, fetch, false, false, { googleOwner: { clientFile: clientPath, email } }),
      message,
    )
    assert.ok(!existsSync(join(vault, 'vault.sqlite')))
  }
  refusedWith(good, undefined, /or neither/)
  refusedWith(undefined, address, /or neither/)
  for (const email of ['', 'owner', 'owner@localhost', ' owner@example.com', 'a@example.com,b@example.com'])
    refusedWith(good, email, /OPENPASSWORD_OWNER_GOOGLE_EMAIL/)
  refusedWith('', address, /absolute path/)
  refusedWith('google-client.json', address, /absolute path/)
  refusedWith(join(dir, 'missing.json'), address, /cannot be opened/)
  const folder = join(dir, 'folder')
  mkdirSync(folder, { mode: 0o700 })
  refusedWith(folder, address, /private regular file/)
  const link = join(dir, 'link.json')
  symlinkSync(good, link)
  refusedWith(link, address, /symbolic link/)
  for (const mode of [0o640, 0o604, 0o620, 0o644]) {
    chmodSync(good, mode)
    refusedWith(good, address, /private regular file/)
  }
  chmodSync(good, 0o600)
  const second = join(dir, 'second.json')
  linkSync(good, second)
  refusedWith(good, address, /private regular file/)
  rmSync(second)
  for (const content of [
    'not json ' + clientSecret,
    '{}',
    JSON.stringify({ client_id: clientId }),
    JSON.stringify({ client_id: clientId, client_secret: '' }),
    JSON.stringify({ installed: { client_id: clientId, client_secret: clientSecret } }),
    JSON.stringify({ web: { client_id: clientId } }),
    JSON.stringify({ web: { client_id: clientId, client_secret: clientSecret }, extra: 1 }),
  ]) {
    clientFile(dir, content)
    assert.throws(
      () => googleOwner({ clientFile: good, email: address }, undefined),
      (error: Error) => /client_id and client_secret/.test(error.message) && !error.message.includes(clientSecret),
    )
  }
  clientFile(dir, undefined, 0o400)
  assert.deepEqual(googleOwner({ clientFile: good, email: 'Owner@Example.com' }, undefined), {
    email: address,
    client: clientId,
    secret: clientSecret,
  })
  assert.equal(googleOwner({}, undefined), undefined)
  // Only ASCII capitals are lowered: the Kelvin sign is not the letter k.
  assert.notEqual(foldAddress('K@example.com'), 'k@example.com')
})

test('a systemd credential is accepted only in its own form and place', () => {
  const credential = { regular: true, links: 1, mode: 0o100440, uid: 0, gid: 0 }
  assert.equal(acceptableClientFile(credential, 61000, true), true)
  assert.equal(acceptableClientFile(credential, 61000, false), false)
  assert.equal(acceptableClientFile({ ...credential, mode: 0o100400, uid: 61000, gid: 61000 }, 61000, true), true)
  for (const change of [{ mode: 0o100444 }, { mode: 0o100460 }, { gid: 100 }, { uid: 1000 }, { links: 2 }, { regular: false }])
    assert.equal(acceptableClientFile({ ...credential, ...change }, 61000, true), false)
})

test('the web client file is accepted as the Google console downloads it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'op-google-download-'))
  try {
    const path = join(dir, 'client.json')
    const web = { client_id: clientId, client_secret: clientSecret, project_id: 'example', redirect_uris: ['https://vault.example.com/api/auth/google/callback'] }
    writeFileSync(path, JSON.stringify({ web }), { mode: 0o600 })
    assert.deepEqual(googleOwner({ clientFile: path, email: 'owner@example.com' }, undefined), {
      email: 'owner@example.com',
      client: clientId,
      secret: clientSecret,
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

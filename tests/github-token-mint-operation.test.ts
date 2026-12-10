import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { service } from '../server/service.ts'
import { mintPermissions } from '../server/github-app-mint.ts'
import { canonical } from '../server/request-digest.ts'

const op = 'github.token.mint'
const origin = 'http://localhost:3000'
const sha = (v: string) => createHash('sha256').update(v).digest('hex')
const NOW = () => Date.now()
const TOKEN = 'ghs_example_minted_token_value_0123456789'
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
const stored = JSON.stringify({ app_id: '4242', private_key: privateKey, owners: ['rodriveracom', 'matorclawson', 'zeroemployeeorg'] })
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status })

// A GitHub that counts what it is asked and answers from what the test gives it.
function fakeGithub(opts: { installations?: unknown; listStatus?: number } = {}) {
  const seen: string[] = []
  const transport = (async (url: string) => {
    seen.push(String(url))
    if (String(url).includes('/access_tokens'))
      return json({ token: TOKEN, expires_at: new Date(NOW() + 3600000).toISOString(), permissions: { ...mintPermissions } })
    return json(
      opts.installations ?? [{ id: 22, account: { login: 'matorclawson' }, suspended_at: null, permissions: { ...mintPermissions } }],
      opts.listStatus,
    )
  }) as unknown as typeof fetch
  return { transport, seen }
}

async function broker(t: { after: (fn: () => Promise<void>) => void }, gh = fakeGithub()) {
  const dir = mkdtempSync(join(tmpdir(), 'op-mint-'))
  const api = service(dir, origin, gh.transport)
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const send = async (method: 'GET' | 'POST', url: string, payload?: object, headers: Record<string, string> = {}) =>
    api.inject({ method, url, payload, headers })
  const login = await send('POST', '/admin/login', { token: readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith('.token'))!), 'utf8') })
  const h = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const created = await send('POST', '/admin/connections', { provider: 'github_app', label: 'Mator reader', external_identity: 'app-4242', secret: stored }, h)
  assert.equal(created.statusCode, 200, created.body)
  const connection = created.json().connection_id as string
  const dbFile = join(dir, 'vault.sqlite')
  const dbRun = (sql: string, ...args: (string | number)[]) => {
    const db = new DatabaseSync(dbFile)
    db.prepare(sql).run(...args)
    db.close()
  }
  const dbAll = (sql: string) => {
    const db = new DatabaseSync(dbFile)
    const rows = db.prepare(sql).all()
    db.close()
    return rows
  }
  const pair = generateKeyPairSync('ed25519')
  const hostId = 'host-' + randomBytes(4).toString('hex')
  const toBind: string[] = []
  const grantFor = async (operations: string[], bind: boolean) => {
    const res = await send('POST', '/admin/grants', { label: 'Doctor', connection_id: connection, operations, hours: 1 }, h)
    if (res.statusCode !== 200) return { res }
    if (bind) toBind.push(String(res.json().device_id))
    return { res, token: String(res.json().access_token) }
  }
  const bindAll = () => {
    if (!toBind.length) return
    const row = dbAll('SELECT tenant FROM connections LIMIT 1')[0] as { tenant: string }
    dbRun('INSERT OR IGNORE INTO cli_hosts VALUES(?,?,?,NULL,?,?,0)', hostId, row.tenant, 'ENG-UK', Date.now() + 1e9, String(pair.publicKey.export({ format: 'jwk' }).x))
    for (const id of toBind.splice(0)) dbRun('INSERT INTO host_grants VALUES(?,?)', id, hostId)
  }
  const mint = async (token: string, key: string, args: object, proved = true) => {
    bindAll()
    const url = '/v1/operations/' + op + ':invoke'
    const payload = { connection_id: connection, operation_id: op, arguments: args, idempotency_key: key }
    const authorization = 'Bearer ' + token
    const headers: Record<string, string> = { 'openpassword-protocol-version': '1', authorization }
    if (proved) {
      const time = String(Date.now()),
        nonce = randomBytes(16).toString('base64url'),
        fp = sha(JSON.stringify([origin, 'POST', url, sha(authorization), sha(JSON.stringify(payload))]))
      headers['openpassword-host'] = [hostId, time, nonce, sign(null, Buffer.from(['OpenPassword.host.1', hostId, time, nonce, fp].join('.')), pair.privateKey).toString('base64url')].join('.')
    }
    return api.inject({ method: 'POST', url, payload, headers })
  }
  return { send, h, connection, grantFor, mint, dbAll, dbRun, dir }
}
const everything = (b: Awaited<ReturnType<typeof broker>>) =>
  JSON.stringify({ events: b.dbAll('SELECT * FROM events'), runs: b.dbAll('SELECT id,state FROM runs') })

test('a connection for the App takes its credential as JSON with an app id and a key, and nothing else', async (t) => {
  const b = await broker(t)
  const base = { app_id: '1', private_key: 'k', owners: ['matorclawson'] }
  for (const secret of [
    'not json',
    '{"app_id":"x","private_key":"k","owners":["a"]}',
    '{"app_id":"1"}',
    JSON.stringify({ app_id: '1', private_key: 'k' }),
    JSON.stringify({ ...base, owners: [] }),
    JSON.stringify({ ...base, owners: ['a/b'] }),
    JSON.stringify({ ...base, owners: ['Dup', 'dup'] }),
    JSON.stringify({ ...base, owners: 'matorclawson' }),
    JSON.stringify({ ...base, installation_id: '2' }),
  ]) {
    const res = await b.send('POST', '/admin/connections', { provider: 'github_app', label: 'bad', external_identity: 'e', secret }, b.h)
    assert.equal(res.statusCode, 422, secret)
  }
})

test('a mint answers the token once, with no-store, and a repeat answers the owner and the end time only', async (t) => {
  const gh = fakeGithub()
  const b = await broker(t, gh)
  const g = await b.grantFor([op], true)
  const first = await b.mint(g.token!, 'one', { owner: 'matorclawson' })
  assert.equal(first.statusCode, 200, first.body)
  assert.equal(first.json().status, 'confirmed')
  assert.equal(first.json().result.token, TOKEN)
  assert.equal(first.json().result.owner, 'matorclawson')
  assert.match(String(first.headers['cache-control']), /no-store/)
  // The receipt covers the owner and the end time, so the token is in no digest and no record of the call.
  const { owner, expires_at } = first.json().result
  assert.equal(first.json().receipt.result_digest, 'sha256:' + sha(canonical({ owner, expires_at })))
  // What GitHub was asked: installations, then one token for the read-only set.
  assert.equal(gh.seen.length, 2)
  const again = await b.mint(g.token!, 'one', { owner: 'matorclawson' })
  assert.equal(again.statusCode, 200, again.body)
  assert.doesNotMatch(again.body, new RegExp(TOKEN))
  assert.equal(again.json().result.owner, 'matorclawson')
  assert.equal(again.json().receipt.replayed, true)
  assert.equal(gh.seen.length, 2, 'a repeat asks GitHub for nothing')
  // The record names the owner and the end, never the token.
  assert.match(everything(b), /Read-only GitHub token minted for matorclawson/)
  assert.doesNotMatch(everything(b), new RegExp(TOKEN))
  assert.doesNotMatch(everything(b), /BEGIN PRIVATE KEY/)
})

test('a mint is refused without a bound computer, a proof, or a plain owner name, and GitHub is not asked', async (t) => {
  const gh = fakeGithub()
  const b = await broker(t, gh)
  const unbound = await b.grantFor([op], false)
  const bound = await b.grantFor([op], true)
  assert.equal((await b.mint(unbound.token!, 'a', { owner: 'matorclawson' }, false)).statusCode, 403)
  assert.equal((await b.mint(bound.token!, 'b', { owner: 'matorclawson' }, false)).statusCode, 403)
  for (const args of [{}, { owner: '../app' }, { owner: 'a b' }, { owner: 'matorclawson', repo: 'x' }, { owner: 7 }]) {
    const res = await b.mint(bound.token!, 'c' + JSON.stringify(args), args)
    assert.equal(res.statusCode, 422, JSON.stringify(args) + ' ' + res.body)
  }
  assert.equal(gh.seen.length, 0)
})

test('what goes wrong is told in classes the command can use, and never with the key or a token', async (t) => {
  const cases: [string, ReturnType<typeof fakeGithub>, string][] = [
    ['an owner the App is not installed for', fakeGithub({ installations: [] }), 'GITHUB_INSTALLATION_MISSING'],
    ['GitHub refusing the App credential', fakeGithub({ listStatus: 401 }), 'GITHUB_NOT_PERMITTED'],
    ['an installation holding more than read', fakeGithub({ installations: [{ id: 22, account: { login: 'matorclawson' }, suspended_at: null, permissions: { ...mintPermissions, contents: 'write' } }] }), 'GITHUB_NOT_PERMITTED'],
    ['a list GitHub got wrong', fakeGithub({ installations: { nope: true } }), 'PROVIDER_MALFORMED'],
  ]
  for (const [what, gh, code] of cases) {
    const b = await broker(t, gh)
    const g = await b.grantFor([op], true)
    const res = await b.mint(g.token!, 'x', { owner: 'matorclawson' })
    assert.equal(res.json().status, 'failed_safe', what + ' ' + res.body)
    assert.equal(res.json().normalized_error.code, code, what)
    assert.doesNotMatch(res.body, /PRIVATE KEY|ghs_/, what)
  }
})

test('if the record of a mint cannot be written, the token is not returned', async (t) => {
  const b = await broker(t)
  const g = await b.grantFor([op], true)
  b.dbRun("CREATE TRIGGER no_mint_record BEFORE INSERT ON events WHEN NEW.action LIKE 'Read-only GitHub token%' BEGIN SELECT RAISE(ABORT,'cannot write'); END")
  const res = await b.mint(g.token!, 'blocked', { owner: 'matorclawson' })
  assert.doesNotMatch(res.body, new RegExp(TOKEN))
  assert.notEqual(res.json().status, 'confirmed')
})

test('in a workspace with no enrolled computer a mint is still refused: it never goes to an unbound grant', async (t) => {
  const gh = fakeGithub()
  const b = await broker(t, gh)
  // No bound grant is made, so no computer is ever enrolled here and the general computer rule does not apply.
  const unbound = await b.grantFor([op], false)
  assert.equal(unbound.res.statusCode, 200, unbound.res.body)
  const res = await b.mint(unbound.token!, 'alone', { owner: 'matorclawson' }, false)
  assert.equal(res.statusCode, 403, res.body)
  assert.match(res.body, /enrolled computer/)
  assert.equal(gh.seen.length, 0)
})

test('an owner that is not on the list is refused and recorded, and GitHub is not asked', async (t) => {
  const gh = fakeGithub()
  const b = await broker(t, gh)
  const g = await b.grantFor([op], true)
  const res = await b.mint(g.token!, 'off-list', { owner: 'someone-else' })
  assert.equal(res.json().status, 'failed_safe', res.body)
  assert.equal(res.json().normalized_error.code, 'GITHUB_NOT_PERMITTED')
  assert.equal(gh.seen.length, 0)
  assert.match(everything(b), /Read-only GitHub token refused for someone-else: not on the list/)
  // An owner on the list is served.
  assert.equal((await b.mint(g.token!, 'on-list', { owner: 'matorclawson' })).json().status, 'confirmed')
})

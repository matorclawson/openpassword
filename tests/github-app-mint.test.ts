import test from 'node:test'
import assert from 'node:assert/strict'
import { createVerify, generateKeyPairSync } from 'node:crypto'
import { MintFailure, mintPermissions, mintReadToken } from '../server/github-app-mint.ts'

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})
const owners = ['rodriveracom', 'matorclawson', 'zeroemployeeorg']
const stored = JSON.stringify({ app_id: '4242', private_key: privateKey, owners })
const NOW = Date.parse('2026-12-10T12:00:00Z')
const SECRET_TOKEN = 'ghs_example_secret_token_value'
const inst = (login: string, id: number, extra: object = {}) => ({
  id,
  account: { login },
  suspended_at: null,
  permissions: { ...mintPermissions },
  ...extra,
})
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status })

// A GitHub that records every request and answers from what the test gives it.
function github(opts: { list?: unknown; mint?: unknown; listStatus?: number; mintStatus?: number } = {}) {
  const seen: { url: string; method: string; headers: Record<string, string>; body?: string }[] = []
  const send = (async (url: string, init: RequestInit) => {
    seen.push({ url, method: String(init.method), headers: init.headers as Record<string, string>, body: init.body as string | undefined })
    if (url.includes('/access_tokens'))
      return json(
        opts.mint ?? { token: SECRET_TOKEN, expires_at: new Date(NOW + 3600000).toISOString(), permissions: { ...mintPermissions } },
        opts.mintStatus,
      )
    return json(opts.list ?? [inst('rodriveracom', 11), inst('matorclawson', 22), inst('zeroemployeeorg', 33)], opts.listStatus)
  }) as unknown as typeof fetch
  return { send, seen }
}
const mint = (g: ReturnType<typeof github>, owner = 'matorclawson') => mintReadToken(stored, owner, g.send, () => NOW)
const refusal = async (p: Promise<unknown>, code: string) => {
  await assert.rejects(p, (e: unknown) => e instanceof MintFailure && e.code === code)
}

test('it mints a read-only token for the owner named, asking for exactly the read-only set and no repository list', async () => {
  const g = github()
  const out = await mint(g)
  assert.deepEqual(out, { token: SECRET_TOKEN, expires_at: new Date(NOW + 3600000).toISOString() })
  const post = g.seen.find((r) => r.method === 'POST')!
  assert.equal(post.url, 'https://api.github.com/app/installations/22/access_tokens')
  assert.deepEqual(JSON.parse(post.body!), { permissions: mintPermissions })
  assert.deepEqual(Object.values(mintPermissions), ['read', 'read', 'read', 'read', 'read'])
})

test('the App JWT is signed by the App key, names the App and lives ten minutes at most', async () => {
  const g = github()
  await mint(g)
  const [h, p, s] = g.seen[0].headers.Authorization.replace('Bearer ', '').split('.')
  assert.equal(createVerify('RSA-SHA256').update(h + '.' + p).verify(publicKey, s, 'base64url'), true)
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString())
  assert.equal(claims.iss, '4242')
  assert.ok(claims.exp - claims.iat <= 600)
})

test('the owner is found by name without regard to case; another owner or a suspended installation is not usable', async () => {
  assert.equal((await mint(github(), 'MatorClawson')).token, SECRET_TOKEN)
  // On the list but not installed there: told apart from an owner that is off the list.
  await refusal(mint(github({ list: [inst('rodriveracom', 11)] })), 'installation_missing')
  await refusal(mint(github({ list: [inst('matorclawson', 22, { suspended_at: '2026-12-01T00:00:00Z' })] })), 'installation_missing')
  const g = github()
  await refusal(mint(g, '../app'), 'installation_missing')
  assert.equal(g.seen.length, 0, 'an owner that is not a GitHub name is refused before anything is sent')
})

test('an installation with more, fewer or write permissions is refused and nothing is minted', async () => {
  for (const permissions of [
    { ...mintPermissions, contents: 'write' },
    { ...mintPermissions, issues: 'read' },
    { metadata: 'read', contents: 'read' },
  ]) {
    const g = github({ list: [inst('matorclawson', 22, { permissions })] })
    await refusal(mint(g), 'permissions_differ')
    assert.equal(g.seen.filter((r) => r.method === 'POST').length, 0)
  }
})

test('a token GitHub minted with other permissions than asked is refused, and its value is not in the error', async () => {
  const g = github({
    mint: { token: SECRET_TOKEN, expires_at: new Date(NOW + 3600000).toISOString(), permissions: { ...mintPermissions, contents: 'write' } },
  })
  await assert.rejects(mint(g), (e: unknown) => {
    assert.ok(e instanceof MintFailure && e.code === 'permissions_differ')
    assert.doesNotMatch(String((e as Error).message), new RegExp(SECRET_TOKEN))
    return true
  })
})

test('answers that are not what GitHub documents are malformed; refusals and outages have their own classes', async () => {
  await refusal(mint(github({ list: { not: 'a list' } })), 'malformed')
  await refusal(mint(github({ mint: { token: SECRET_TOKEN } })), 'malformed')
  for (const expires_at of ['not a date', new Date(NOW - 1000).toISOString(), new Date(NOW + 3 * 3600000).toISOString()])
    await refusal(mint(github({ mint: { token: SECRET_TOKEN, expires_at, permissions: { ...mintPermissions } } })), 'malformed')
  await refusal(mint(github({ listStatus: 401 })), 'denied')
  await refusal(mint(github({ mintStatus: 403 })), 'denied')
  await refusal(mint(github({ listStatus: 500 })), 'refused')
  await refusal(mint(github({ mintStatus: 422 })), 'refused')
  const down = (async () => {
    throw new Error('connect ECONNREFUSED')
  }) as unknown as typeof fetch
  await refusal(mintReadToken(stored, 'matorclawson', down, () => NOW), 'unreachable')
  await refusal(mintReadToken('{"app_id":"1","installation_id":"2","private_key":"x","repository_ids":[1]}', 'matorclawson', github().send, () => NOW), 'malformed')
  // A credential without its list of owners is not usable.
  await refusal(mintReadToken(JSON.stringify({ app_id: '4242', private_key: privateKey }), 'matorclawson', github().send, () => NOW), 'malformed')
  await refusal(mintReadToken(JSON.stringify({ app_id: '4242', private_key: privateKey, owners: [] }), 'matorclawson', github().send, () => NOW), 'malformed')
  await refusal(mintReadToken('not json', 'matorclawson', github().send, () => NOW), 'malformed')
})

test('an owner that is not on the list is refused before GitHub is asked anything, whatever is installed there', async () => {
  // The App is installed for this owner too (anyone may install a public App); the list is what decides.
  const g = github({ list: [inst('rodriveracom', 11), inst('someone-else', 99)] })
  await refusal(mint(g, 'someone-else'), 'owner_not_allowed')
  assert.equal(g.seen.length, 0, 'not a single request is made for an owner off the list')
  // The list is matched without regard to case, and each owner on it is served.
  assert.equal((await mint(github({ list: [inst('zeroemployeeorg', 33)] }), 'ZeroEmployeeOrg')).token, SECRET_TOKEN)
})

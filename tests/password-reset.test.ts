import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'

const origin = 'http://localhost:3000'

async function broker(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'reset-'))
  const api = service(join(dir, 'vault'), origin)
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await api.listen({ host: '127.0.0.1', port: 0 })
  const port = (api.server.address() as { port: number }).port
  const post = (url: string, payload: object, cookie?: string) =>
    api.inject({ method: 'POST', url, payload, headers: { origin, ...(cookie ? { cookie } : {}) } })
  const session = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0]
  const token = readFileSync(join(dir, 'vault', 'operator.token'), 'utf8').trim()
  const created = await post('/auth/setup', { username: 'boss', password: 'a-long-password', token })
  assert.equal(created.statusCode, 200, created.body)
  const owner = session(created)
  const signIn = async (username: string, password: string) => (await post('/auth/password', { username, password })).statusCode
  const signedIn = async (cookie: string) => (await api.inject({ url: '/profile', headers: { cookie } })).statusCode === 200
  // The command the host runs, against this broker.
  const reset = (challenge: string, ...flags: string[]) =>
    new Promise<{ status: number; code: string; said: string }>((done) => {
      execFile(
        process.execPath,
        ['--import', 'tsx', 'packages/cli/index.ts', 'auth', 'reset', challenge, ...flags],
        { env: { ...process.env, HOME: dir, OPENPASSWORD_HOME: join(dir, 'vault'), OPENPASSWORD_PORT: String(port) } },
        (error, stdout, stderr) => done({ status: error ? 1 : 0, code: stdout.trim(), said: stderr }),
      )
    })
  const begin = async (username: string) => {
    const res = await post('/auth/reset/begin', { username })
    assert.equal(res.statusCode, 200, res.body)
    return { challenge: res.json().challenge as string, cookie: session(res) }
  }
  return { database: join(dir, 'vault', 'vault.sqlite'), post, session, owner, signIn, signedIn, reset, begin }
}

test('the host turns a browser challenge into one password reset, and every session of that account ends', async (t) => {
  const b = await broker(t)
  const invite = await b.post('/admin/members', { label: 'Reader', role: 'viewer' }, b.owner)
  const member = b.session(await b.post('/admin/login', { token: invite.json().token }))
  assert.equal((await b.post('/profile/password', { username: 'reader', password: 'another-password' }, member)).statusCode, 200)

  const asked = await b.begin('boss'),
    other = await b.begin('boss')
  const answer = await b.reset(asked.challenge)
  assert.equal(answer.status, 0, answer.said)
  assert.match(answer.said, /"boss" \(owner\)/)
  assert.notEqual((await b.reset(asked.challenge)).status, 0, 'one code for a challenge')

  const finish = (cookie: string, code = answer.code) => b.post('/auth/reset/finish', { code, password: 'the-new-password' }, cookie)
  assert.equal((await finish(other.cookie)).statusCode, 403, 'another browser')
  assert.equal((await finish(asked.cookie, '0'.repeat(32))).statusCode, 403, 'another code')
  assert.equal((await finish(asked.cookie)).statusCode, 200)
  assert.equal((await finish(asked.cookie)).statusCode, 403, 'once')

  assert.equal(await b.signedIn(b.owner), false)
  assert.equal(await b.signedIn(member), true, 'other accounts stay signed in')
  assert.equal(await b.signIn('boss', 'a-long-password'), 401)
  assert.equal(await b.signIn('boss', 'the-new-password'), 200)
  assert.equal(await b.signIn('reader', 'another-password'), 200)
})

test('a name with no account is answered alike in the browser, and the host is told', async (t) => {
  const b = await broker(t)
  const asked = await b.begin('nobody')
  assert.match(asked.challenge, /^[0-9a-f]{32}$/)
  const answer = await b.reset(asked.challenge)
  assert.notEqual(answer.status, 0)
  assert.equal(answer.code, '')
  assert.match(answer.said, /No account has that username/)
  const forged = await b.post('/auth/reset/confirm', { challenge: asked.challenge, issued: Date.now(), removePasskeys: false, proof: 'a'.repeat(64) })
  assert.equal(forged.statusCode, 403)
})

test('an owner with no password chooses a username while resetting', async (t) => {
  const b = await broker(t)
  // As an owner who signs in with a passkey or a connected account alone is left.
  const db = new DatabaseSync(b.database)
  db.prepare("DELETE FROM profile_password WHERE id='owner'").run()
  db.close()
  const asked = await b.begin('')
  const answer = await b.reset(asked.challenge)
  assert.equal(answer.status, 0, answer.said)
  assert.match(answer.said, /no username yet/)
  const finish = (extra: object) => b.post('/auth/reset/finish', { code: answer.code, password: 'the-new-password', ...extra }, asked.cookie)
  assert.equal((await finish({})).statusCode, 422)
  assert.equal((await finish({ username: 'boss' })).statusCode, 200)
  assert.equal(await b.signIn('boss', 'the-new-password'), 200)
})

test('a reset ends every other code for that account, however it was named, and a code stays with its account', async (t) => {
  const b = await broker(t)
  const blank = await b.begin(''),
    named = await b.begin('boss')
  const first = await b.reset(blank.challenge),
    second = await b.reset(named.challenge)
  const spend = (code: string, cookie: string, password = 'the-new-password') => b.post('/auth/reset/finish', { code, password }, cookie)
  assert.equal((await spend(first.code, blank.cookie)).statusCode, 200)
  assert.equal((await spend(second.code, named.cookie, 'a-third-password')).statusCode, 403)

  // The name passes to someone else between the code and its use: the code still sets the account the command named.
  const late = await b.begin('boss'),
    code = (await b.reset(late.challenge)).code
  const db = new DatabaseSync(b.database)
  db.prepare("UPDATE profile_password SET username='renamed' WHERE id='owner'").run()
  db.prepare("INSERT INTO profile_password VALUES('other','boss','00','00')").run()
  db.close()
  assert.equal((await spend(code, late.cookie, 'a-third-password')).statusCode, 200)
  assert.equal(await b.signIn('renamed', 'a-third-password'), 200)
})

test('passkeys are kept by a reset unless the host asks for their removal', async (t) => {
  const b = await broker(t)
  const db = new DatabaseSync(b.database)
  t.after(() => db.close())
  db.prepare("INSERT INTO passkeys VALUES('old-key','owner','h',x'00',0,'Laptop')").run()
  const count = () => Number(db.prepare('SELECT count(*) AS n FROM passkeys').get()!.n)
  const reset = async (...flags: string[]) => {
    const asked = await b.begin('boss'),
      answer = await b.reset(asked.challenge, ...flags)
    assert.equal(answer.status, 0, answer.said)
    assert.equal((await b.post('/auth/reset/finish', { code: answer.code, password: 'the-new-password' }, asked.cookie)).statusCode, 200)
    return answer.said
  }
  assert.match(await reset(), /keeps its 1 passkey/)
  assert.equal(count(), 1)
  assert.match(await reset('--remove-passkeys'), /also removes the account’s passkeys \(1\)/)
  assert.equal(count(), 0)
})

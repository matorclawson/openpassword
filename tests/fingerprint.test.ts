import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { deviceName } from '../app/device-name.ts'
import { service } from '../server/service.ts'
import { authenticator } from './authenticator.ts'

async function broker(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'fingerprint-')),
    api = service(dir)
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(async () => {
    db.close()
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const login = await api.inject({
    url: '/admin/login',
    method: 'POST',
    payload: { token: readFileSync(join(dir, 'operator.token'), 'utf8') },
  })
  const cookie = String(login.headers['set-cookie']).split(';')[0]
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    api.inject({ method: 'POST', url, payload, headers: { cookie, ...headers } })
  const begin = (proof?: string) =>
    post('/profile/passkeys/begin', {}, proof ? { 'openpassword-approval': proof } : {})
  const finish = (
    key: ReturnType<typeof authenticator>,
    attempt: { id: string; options: { challenge: string } },
  ) =>
    post('/profile/passkeys/finish', {
      id: attempt.id,
      label: 'Mac, Chrome',
      response: key.register(attempt.options.challenge),
    })
  async function approve(key: ReturnType<typeof authenticator>) {
    const refused = await begin()
    assert.equal(refused.statusCode, 428, refused.body)
    const { id, options } = refused.json().approval
    const answer = await post('/profile/passkeys/approve', {
      id,
      response: key.assert(options.challenge),
    })
    assert.equal(answer.statusCode, 200, answer.body)
    return String(answer.json().proof)
  }
  const labels = async () =>
    (await api.inject({ url: '/profile/passkeys', headers: { cookie } }))
      .json()
      .map((k: { label: string }) => k.label)
  return { db, post, begin, finish, approve, labels }
}

test('a first passkey needs only a recent sign-in, and a later one an approval by it', async (t) => {
  const b = await broker(t)
  const mac = authenticator(),
    phone = authenticator('second-credential')
  const first = await b.begin()
  assert.equal(first.statusCode, 200, first.body)
  assert.equal(first.json().options.authenticatorSelection.userVerification, 'required')
  assert.equal((await b.finish(mac, first.json())).statusCode, 200)
  // A recent sign-in no longer suffices.
  assert.equal((await b.begin()).statusCode, 428)
  const second = await b.begin(await b.approve(mac))
  assert.equal(second.statusCode, 200, second.body)
  const added = await b.finish(phone, second.json())
  assert.equal(added.statusCode, 200, added.body)
  assert.deepEqual(await b.labels(), ['Mac, Chrome', 'Mac, Chrome 2'])
})

test('an old sign-in, or one never recorded, cannot set up a first passkey', async (t) => {
  const b = await broker(t)
  for (const sql of ['UPDATE session_signins SET at=at-300001', 'DELETE FROM session_signins']) {
    b.db.exec(sql)
    assert.equal((await b.begin()).statusCode, 403, sql)
    assert.equal((await b.post('/profile/passkeys/begin', { password: 'anything' })).statusCode, 403)
  }
})

test('a first ceremony cannot finish after the sign-in has aged out', async (t) => {
  const b = await broker(t)
  const mac = authenticator()
  for (const sql of [
    'UPDATE session_signins SET at=at-300001',
    'UPDATE session_signins SET at=at+600000',
    'DELETE FROM session_signins',
  ]) {
    const begun = await b.begin()
    assert.equal(begun.statusCode, 200, begun.body)
    b.db.exec(sql)
    assert.equal((await b.finish(mac, begun.json())).statusCode, 403, sql)
    assert.deepEqual(await b.labels(), [])
    b.db.exec('INSERT OR REPLACE INTO session_signins SELECT token,' + Date.now() + ' FROM sessions')
  }
  assert.equal((await b.finish(mac, (await b.begin()).json())).statusCode, 200)
})

test('an unapproved first ceremony cannot finish once another passkey exists', async (t) => {
  const b = await broker(t)
  const mine = authenticator(),
    other = authenticator('second-credential')
  const held = (await b.begin()).json()
  const quick = (await b.begin()).json()
  assert.equal((await b.finish(mine, quick)).statusCode, 200)
  assert.equal((await b.finish(other, held)).statusCode, 403)
  assert.deepEqual(await b.labels(), ['Mac, Chrome'])
})

test('a passkey is named from the device and browser', () => {
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) '
  assert.equal(deviceName(mac + 'Chrome/140.0 Safari/537.36'), 'Mac, Chrome')
  assert.equal(deviceName(mac + 'Version/19.0 Safari/605.1.15'), 'Mac, Safari')
  assert.equal(
    deviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0) Version/19.0 Mobile Safari/604.1'),
    'iPhone, Safari',
  )
  assert.equal(
    deviceName('Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Safari/537.36 Edg/140.0'),
    'Windows, Edge',
  )
  assert.equal(deviceName('Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Firefox/140.0'), 'Linux, Firefox')
  assert.equal(deviceName(''), 'This device, browser')
})

import { authenticator } from './authenticator.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { service } from '../server/service.ts'

test('approval pins preview, rejects stale changes and revokes on restore, with durable proof replay protection', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-bound-'))
  const origin = 'http://localhost:4141'
  let api = service(dir, origin)
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(async () => {
    db.close()
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const login = await api.inject({
    method: 'POST',
    url: '/admin/login',
    payload: { token: readFileSync(join(dir, 'operator.token'), 'utf8') },
  })
  const cookie = String(login.headers['set-cookie']).split(';')[0]
  const made = authenticator('fixture', origin)
  const post = async (url: string, payload: object, method: 'POST' | 'PUT' = 'POST') => {
    const res = await api.inject({ method, url, payload, headers: { cookie } })
    if (res.statusCode !== 428) return res
    const { id, options } = res.json().approval
    const r = await api.inject({
      method: 'POST',
      url: '/profile/passkeys/approve',
      headers: { cookie },
      payload: { id, response: made.assert(options.challenge) },
    })
    assert.equal(r.statusCode, 200, r.body)
    return api.inject({
      method,
      url,
      payload,
      headers: { cookie, 'openpassword-approval': String(r.json().proof) },
    })
  }
  const item = (
    await post('/admin/items', { title: 'Synthetic', username: '', value: 'synthetic-v1' })
  ).json().id
  const tenant = db.prepare('SELECT tenant FROM items WHERE id=?').get(item)!.tenant
  const host = generateKeyPairSync('ed25519'),
    agent = generateKeyPairSync('ed25519')
  db.prepare(
    "INSERT INTO cli_hosts(id,tenant,label,pub,expires) VALUES('host-fixture',?,'test',?,0)",
  ).run(tenant, host.publicKey.export({ format: 'jwk' }).x!)
  db.exec(
    "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<150) INSERT INTO host_nonces SELECT 'old',i,1 FROM n",
  )
  const hash = (s: string) => createHash('sha256').update(s).digest('hex')
  function proof(url: string, payload: object) {
    const at = String(Date.now()),
      nonce = randomBytes(16).toString('base64url')
    const body = hash(JSON.stringify(payload))
    const fp = hash(JSON.stringify([origin, 'POST', url, hash(''), body]))
    const head = ['host-fixture', at, nonce].join('.')
    const stamp =
      head +
      '.' +
      sign(null, Buffer.from('OpenPassword.host.1.' + head + '.' + fp), host.privateKey).toString(
        'base64url',
      )
    const message = ['OpenPassword.agent.1', origin, 'POST', url, body, stamp].join('\n')
    return {
      method: 'POST' as const,
      url,
      payload,
      headers: {
        'openpassword-protocol-version': '1',
        'openpassword-host': stamp,
        'openpassword-agent': sign(null, Buffer.from(message), agent.privateKey).toString(
          'base64url',
        ),
      },
    }
  }
  const req = proof('/v1/secrets/requests', {
    agent: 'bench',
    key: agent.publicKey.export({ format: 'jwk' }).x,
    name: 'key',
    purpose: 'test',
    hours: 1,
  })
  const first = await api.inject(req)
  assert.equal(first.statusCode, 200, first.body)
  assert.equal(db.prepare("SELECT count(*) n FROM host_nonces WHERE host='old'").get()!.n, 86)
  const id = first.json().id
  await api.close()
  api = service(dir, origin)
  assert.equal((await api.inject(req)).statusCode, 403)
  db.prepare('INSERT INTO passkeys VALUES(?,?,?,?,?,?)').run(
    made.id,
    'owner',
    'handle',
    made.cose as never,
    0,
    'fixture',
  )
  const approve = (expected: object) =>
    post('/admin/secret-access/' + id + '/approve', {
      item_id: item,
      hours: 1,
      shown_purpose: 'test',
      always: true,
      ...expected,
    })
  const change = '/admin/items/' + item
  assert.equal(
    (await post(change, { expected_version: 1, category: 'api_credentials' })).statusCode,
    200,
  )
  assert.ok((await approve({})).statusCode >= 400)
  for (const [expected_version, expected_category] of [
    [1, 'password'],
    [2, 'password'],
    [1, 'api_credentials'],
  ]) {
    assert.equal((await approve({ expected_version, expected_category })).statusCode, 409)
  }
  assert.equal(db.prepare('SELECT count(*) n FROM secret_rules').get()!.n, 0)
  assert.equal(db.prepare('SELECT count(*) n FROM secret_approvers').get()!.n, 0)
  const success = await approve({ expected_version: 2, expected_category: 'api_credentials' })
  assert.equal(success.statusCode, 200, success.body)
  const stale = { access_id: id, expected_version: 1, expected_category: 'password' }
  const rules = '/admin/secret-items/' + item + '/rules'
  assert.equal((await post(rules, stale, 'PUT')).statusCode, 409)
  assert.equal(
    (await post('/admin/secret-rules', { ...stale, item_id: item, name: 'test', hours: 1 }))
      .statusCode,
    409,
  )
  assert.equal(db.prepare('SELECT count(*) n FROM item_release_rules').get()!.n, 0)

  assert.equal(db.prepare('SELECT count(*) n FROM secret_rules').get()!.n, 1)
  assert.equal(
    (await post(change + '/restore', { expected_version: 2, version: 1 })).statusCode,
    200,
  )
  assert.equal(db.prepare('SELECT count(*) n FROM secret_rules').get()!.n, 0)
  const denied = await api.inject(
    proof('/v1/secrets/requests/' + id + '/issue', { delivery: 'command' }),
  )
  assert.equal(denied.statusCode, 409, denied.body)
  assert.ok(!denied.body.includes('synthetic-v1'))
  const latest = (await api.inject({ url: '/admin/secret-access', headers: { cookie } })).json()
    .items[0]
  const current = { access_id: id, expected_version: 3, expected_category: latest.category }
  assert.equal(
    (await post('/admin/secret-rules', { ...current, item_id: item, name: 'test', hours: 1 }))
      .statusCode,
    200,
  )
  assert.equal((await post(rules, current, 'PUT')).statusCode, 200)
  assert.equal(db.prepare('SELECT count(*) n FROM secret_rules').get()!.n, 0)
})

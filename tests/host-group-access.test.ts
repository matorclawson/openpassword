import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { authenticator } from './authenticator.ts'
import { checkGroupEnrollment } from '../packages/cli/host.ts'

// A computer says when it connects that its bridge may serve a group of accounts; the owner is told before approving
// (a computer that asked) or on the list afterwards (a computer connected with a code), and the event log says it.
async function broker(t: { after: (fn: () => unknown) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'host-group-')),
    origin = 'https://vault.example',
    api = service(dir, origin)
  t.after(async () => {
    await api.close().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  })
  const send = (url: string, body?: object, headers: Record<string, string> = {}) =>
    api.inject({ url, method: body ? 'POST' : 'GET', payload: body, headers: { 'openpassword-protocol-version': '1', ...headers } })
  const cookie = String(
    (await send('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') })).headers['set-cookie'],
  ).split(';')[0]
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(() => {
    try {
      db.close()
    } catch {}
  })
  const passkey = authenticator('example-credential', origin)
  db.prepare('INSERT INTO passkeys VALUES(?,?,?,?,?,?)').run(passkey.id, 'owner', 'handle', passkey.cose, 0, 'fixture')
  async function admin(url: string, payload: object) {
    const first = await send(url, payload, { cookie })
    if (first.statusCode !== 428) return first
    const { id, options } = first.json().approval
    const proof = await send('/profile/passkeys/approve', { id, response: passkey.assert(options.challenge) }, { cookie })
    return send(url, payload, { cookie, 'openpassword-approval': String(proof.json().proof) })
  }
  const workspace = async () => (await send('/admin/workspace', undefined, { cookie })).json()
  const key = () => String(generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x)
  const events = () => JSON.stringify(db.prepare('SELECT * FROM events').all())
  return { api, send, cookie, admin, workspace, key, db, events, dir, origin }
}

test('a computer connected with a code says whether it may serve a group; the broker says it back and lists it', async (t) => {
  const b = await broker(t)
  const connect = async (label: string, group?: boolean) => {
    const made = await b.admin('/admin/hosts', { label })
    assert.equal(made.statusCode, 200, made.body)
    const ticket = String(made.json().ticket)
    return b.send('/v1/hosts/enroll', { ticket, key: b.key(), ...(group === undefined ? {} : { group_access: group }) })
  }
  const plain = await connect('plain')
  assert.equal(plain.statusCode, 200, plain.body)
  assert.equal(plain.json().group_access, false)
  const grouped = await connect('grouped', true)
  assert.equal(grouped.statusCode, 200, grouped.body)
  assert.equal(grouped.json().group_access, true)
  const listed = Object.fromEntries((await b.workspace()).hosts.map((h: { label: string; group_access: number }) => [h.label, h.group_access]))
  assert.deepEqual(listed, { plain: 0, grouped: 1 })
  assert.match(b.events(), /Host connected \(group access\)/)
  // Only a boolean is a declaration.
  const bad = await connect('bad', 'yes' as unknown as boolean)
  assert.ok(bad.statusCode >= 400 && bad.statusCode < 500, String(bad.statusCode))
})

test('a computer that asks says it may serve a group, the owner is shown that before approving, and it is kept', async (t) => {
  const b = await broker(t)
  const ask = async (label: string, group?: boolean) => {
    const res = await b.send('/v1/hosts/enrollments', { label, key: b.key(), ...(group === undefined ? {} : { group_access: group }) })
    assert.equal(res.statusCode, 200, res.body)
    return res.json()
  }
  for (const group of [undefined, false, true]) {
    const req = await ask('box-' + String(group), group)
    assert.equal(req.group_access, group === true)
    const link = req.approve_url.split('#')[1]
    const shown = await b.send('/admin/host-requests/' + req.request_id + '/view', { link }, { cookie: b.cookie })
    assert.equal(shown.statusCode, 200, shown.body)
    assert.equal(shown.json().group_access, group === true)
    const approved = await b.admin('/admin/host-requests/' + req.request_id + '/approve', { link, shown_code: req.code })
    assert.equal(approved.statusCode, 200, approved.body)
    assert.equal(Number(b.db.prepare('SELECT group_access FROM cli_hosts WHERE id=?').get(approved.json().host_id)!.group_access), group === true ? 1 : 0)
  }
  assert.equal((b.events().match(/Host connected \(group access\)/g) ?? []).length, 1)
})

test('a broker that already has computers starts again without losing them or their flag', async (t) => {
  const b = await broker(t)
  const made = await b.admin('/admin/hosts', { label: 'kept' })
  await b.send('/v1/hosts/enroll', { ticket: String(made.json().ticket), key: b.key(), group_access: true })
  b.db.close()
  await b.api.close()
  const again = service(b.dir, b.origin)
  t.after(() => again.close())
  const cookie = String(
    (await again.inject({ url: '/admin/login', method: 'POST', payload: { token: readFileSync(join(b.dir, 'operator.token'), 'utf8') }, headers: { 'openpassword-protocol-version': '1' } })).headers['set-cookie'],
  ).split(';')[0]
  const ws = (await again.inject({ url: '/admin/workspace', headers: { cookie } })).json()
  assert.deepEqual(ws.hosts.map((h: { label: string; group_access: number }) => [h.label, h.group_access]), [['kept', 1]])
})

test('a bridge serves a group only for a computer that was connected as one', () => {
  checkGroupEnrollment(true, true)
  checkGroupEnrollment(true, false)
  checkGroupEnrollment(false, false)
  checkGroupEnrollment(undefined, false)
  assert.throws(() => checkGroupEnrollment(undefined, true), /connected without group access/)
  assert.throws(() => checkGroupEnrollment(false, true), /connected without group access/)
})

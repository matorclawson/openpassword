import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { authenticator } from './authenticator.ts'

// A computer the owner removed asks again, signed with its old key. That proof names the workspace, so the request is
// listed for that workspace's owner and can be decided without the secret link. One that proves nothing is not listed.
test('a removed computer that asks again shows in its workspace’s approvals, and only there', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'host-returning-')),
    origin = 'https://vault.example',
    api = service(dir, origin)
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const send = (url: string, body?: object, headers: Record<string, string> = {}, method?: 'DELETE') =>
    api.inject({
      url,
      method: method ?? (body ? 'POST' : 'GET'),
      payload: body,
      headers: { 'openpassword-protocol-version': '1', ...headers },
    })
  const login = async (token: string) =>
    String((await send('/admin/login', { token })).headers['set-cookie']).split(';')[0]
  const cookie = await login(readFileSync(join(dir, 'operator.token'), 'utf8'))
  const editor = await login((await send('/admin/members', { label: 'Joe', role: 'editor' }, { cookie })).json().token)
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(() => db.close())
  const passkey = authenticator('example-credential', origin)
  db.prepare('INSERT INTO passkeys VALUES(?,?,?,?,?,?)').run(passkey.id, 'owner', 'handle', passkey.cose, 0, 'fixture')
  async function admin(url: string, payload?: object, method?: 'DELETE') {
    const first = await send(url, payload, { cookie }, method)
    if (first.statusCode !== 428) return first
    const { id, options } = first.json().approval
    const proof = await send('/profile/passkeys/approve', { id, response: passkey.assert(options.challenge) }, { cookie })
    return send(url, payload, { cookie, 'openpassword-approval': String(proof.json().proof) }, method)
  }
  const workspace = async (c = cookie) => (await send('/admin/workspace', undefined, { cookie: c })).json()

  // A connected computer, then removed.
  const keys = generateKeyPairSync('ed25519')
  const host = (await admin('/admin/hosts', { label: 'Mac mini' })).json()
  const enrolled = await send('/v1/hosts/enroll', { ticket: host.ticket, key: String(keys.publicKey.export({ format: 'jwk' }).x) })
  assert.equal(enrolled.statusCode, 200, enrolled.body + JSON.stringify(host))
  assert.equal((await admin('/admin/hosts/' + host.id, undefined, 'DELETE')).statusCode, 200)

  const hash = (v: string) => createHash('sha256').update(v).digest('hex')
  const proofFor = (id: string, key: typeof keys.privateKey, body: object) => {
    const parts = [id, String(Date.now()), randomBytes(16).toString('base64url')]
    const fingerprint = hash(JSON.stringify([origin, 'POST', '/v1/hosts/enrollments', hash(''), hash(JSON.stringify(body))]))
    const sig = sign(null, Buffer.from(['OpenPassword.host.1', ...parts, fingerprint].join('.')), key).toString('base64url')
    return [...parts, sig].join('.')
  }
  const ask = (label: string, signed?: { id: string; key: typeof keys.privateKey }) => {
    const key = String(generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x),
      body = { label, key }
    return send('/v1/hosts/enrollments', body, signed ? { 'openpassword-host': proofFor(signed.id, signed.key, body) } : {})
  }

  const stranger = await ask('Unknown box')
  assert.equal(stranger.statusCode, 200, stranger.body)
  const forged = await ask('Forged', { id: host.id, key: generateKeyPairSync('ed25519').privateKey })
  assert.equal(forged.statusCode, 403, forged.body)
  assert.deepEqual((await workspace()).host_requests, [])

  const asked = await ask('Mac mini', { id: host.id, key: keys.privateKey })
  assert.equal(asked.statusCode, 200, asked.body)
  const req = asked.json()
  const listed = (await workspace()).host_requests
  assert.deepEqual(listed.map((h: { id: string; label: string; replaces: string }) => [h.id, h.label, h.replaces]), [
    [req.request_id, 'Mac mini', 'Mac mini'],
  ])
  assert.equal(listed[0].code, req.code)
  // Not for an editor, and not for the stranger's request.
  assert.deepEqual((await workspace(editor)).host_requests, [])
  const url = '/admin/host-requests/' + req.request_id
  assert.equal((await send(url + '/view', {}, { cookie })).statusCode, 200)
  assert.equal((await send('/admin/host-requests/' + stranger.json().request_id + '/view', {}, { cookie })).statusCode, 404)
  assert.equal((await send(url + '/view', {}, { cookie: editor })).statusCode, 403)
  // The printed link does not get round the binding: another workspace's owner is refused with it, too.
  const link = req.approve_url.split('#')[1]
  const home = (await workspace()).tenant
  const other = (await admin('/admin/workspaces', { label: 'Other team' })).json()
  assert.equal((await send('/admin/switch', { id: other.id }, { cookie })).statusCode, 200)
  assert.equal((await send(url + '/view', { link }, { cookie })).statusCode, 404)
  assert.equal((await send(url + '/view', {}, { cookie })).statusCode, 404)
  assert.equal((await send('/admin/switch', { id: home }, { cookie })).statusCode, 200)
  assert.equal((await send(url + '/view', { link }, { cookie })).statusCode, 200)

  assert.equal((await admin(url + '/approve', { shown_code: 'AAAA-AAAA' })).statusCode, 409)
  const approved = await admin(url + '/approve', { shown_code: req.code })
  assert.equal(approved.statusCode, 200, approved.body)
  assert.deepEqual((await workspace()).host_requests, [])
  assert.equal(
    (await send('/v1/hosts/enrollments/' + req.request_id + '/status', { poll_token: req.poll_token })).json().state,
    'approved',
  )
})

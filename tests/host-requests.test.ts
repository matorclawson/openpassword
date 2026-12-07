import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { authenticator } from './authenticator.ts'

// A computer connects without a ticket: it asks with its label and key, the owner opens the printed link, compares
// the code and key fingerprint, and approves with a passkey (release-056, Architect dacfb79b).
test('a computer asks to connect and the owner approves it from the link with a passkey', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'host-requests-')),
    origin = 'https://vault.example',
    api = service(dir, origin)
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const send = (url: string, body?: object, headers: Record<string, string> = {}) =>
    api.inject({
      url,
      method: body ? 'POST' : 'GET',
      payload: body,
      headers: { 'openpassword-protocol-version': '1', ...headers },
    })
  const login = async (token: string) =>
    String((await send('/admin/login', { token })).headers['set-cookie']).split(';')[0]
  const cookie = await login(readFileSync(join(dir, 'operator.token'), 'utf8'))
  const member = await login(
    (await send('/admin/members', { label: 'Joe', role: 'editor' }, { cookie })).json().token,
  )
  const hostKey = () => String(generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x)
  const ask = (key: string, label = 'Build box', ip = '203.0.113.7') =>
    api.inject({
      url: '/v1/hosts/enrollments',
      method: 'POST',
      payload: { label, key },
      remoteAddress: ip,
      headers: { 'openpassword-protocol-version': '1' },
    })
  const status = (id: string, poll_token: string) =>
    send('/v1/hosts/enrollments/' + id + '/status', { poll_token })

  const key = hostKey()
  const asked = await ask(key)
  assert.equal(asked.statusCode, 200, asked.body)
  const req = asked.json()
  assert.match(req.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  assert.doesNotMatch(req.code, /[01IOL]/)
  const print = createHash('sha256')
    .update(Buffer.from(key, 'base64url'))
    .digest('hex')
    .slice(0, 16)
  assert.equal(req.key_fingerprint.replaceAll(' ', ''), print)
  const [path, link] = req.approve_url.split('#')
  assert.equal(path, origin + '/computers/approve/' + req.request_id)
  assert.deepEqual((await status(req.request_id, req.poll_token)).json(), { state: 'waiting' })
  // The poll token is the requester's alone.
  assert.equal((await status(req.request_id, link)).statusCode, 403)

  // Seeing the request needs the owner's session and the link's secret; nothing about it is listed anywhere else.
  const view = (headers: Record<string, string>) =>
    send('/admin/host-requests/' + req.request_id, undefined, headers)
  assert.equal((await view({ cookie, 'openpassword-link': req.poll_token })).statusCode, 404)
  assert.equal((await view({ cookie: member, 'openpassword-link': link })).statusCode, 403)
  const shown = await view({ cookie, 'openpassword-link': link })
  assert.equal(shown.statusCode, 200, shown.body)
  assert.equal(shown.json().code, req.code)
  assert.equal(shown.json().key_fingerprint, req.key_fingerprint)
  assert.equal(shown.json().label, 'Build box')
  const workspace = async () => (await send('/admin/workspace', undefined, { cookie })).json()
  assert.equal((await workspace()).hosts.length, 0)

  // An owner without a passkey cannot connect a computer at all.
  const approveUrl = '/admin/host-requests/' + req.request_id + '/approve'
  const bare = await send(approveUrl, { link, shown_code: req.code }, { cookie })
  assert.equal(bare.statusCode, 403, bare.body)
  assert.match(bare.body, /passkey/)

  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(() => db.close())
  const passkey = authenticator('example-credential', origin)
  db.prepare('INSERT INTO passkeys VALUES(?,?,?,?,?,?)').run(
    passkey.id,
    'owner',
    'handle',
    passkey.cose,
    0,
    'fixture',
  )
  async function admin(url: string, payload: object) {
    const first = await send(url, payload, { cookie })
    if (first.statusCode !== 428) return first
    const { id, options } = first.json().approval
    const proof = await send(
      '/profile/passkeys/approve',
      { id, response: passkey.assert(options.challenge) },
      { cookie },
    )
    assert.equal(proof.statusCode, 200, proof.body)
    return send(url, payload, { cookie, 'openpassword-approval': String(proof.json().proof) })
  }

  // The approval names the code the owner was shown; another request's code is refused.
  const wrong = await admin(approveUrl, { link, shown_code: 'AAAA-AAAA' })
  assert.equal(wrong.statusCode, 409, wrong.body)
  const approved = await admin(approveUrl, { link, shown_code: req.code })
  assert.equal(approved.statusCode, 200, approved.body)
  const hostId = approved.json().host_id
  assert.deepEqual((await status(req.request_id, req.poll_token)).json(), {
    state: 'approved',
    host_id: hostId,
  })
  // The computer is in this workspace, connected with the key it asked with.
  const hosts = (await workspace()).hosts
  assert.deepEqual(
    hosts.map((h: { id: string; label: string; enrolled: number }) => [h.id, h.label, h.enrolled]),
    [[hostId, 'Build box', 1]],
  )
  assert.equal(String(db.prepare('SELECT pub FROM cli_hosts WHERE id=?').get(hostId)!.pub), key)
  // A decided request cannot be decided again, and the same key cannot be connected twice.
  assert.equal((await admin(approveUrl, { link, shown_code: req.code })).statusCode, 404)
  const again = (await ask(key, 'Build box again')).json()
  const twice = await admin('/admin/host-requests/' + again.request_id + '/approve', {
    link: again.approve_url.split('#')[1],
    shown_code: again.code,
  })
  assert.equal(twice.statusCode, 409, twice.body)

  // Refused: the computer's next poll says so.
  const other = (await ask(hostKey(), 'Laptop')).json()
  const denied = await admin('/admin/host-requests/' + other.request_id + '/deny', {
    link: other.approve_url.split('#')[1],
  })
  assert.equal(denied.statusCode, 200, denied.body)
  assert.deepEqual((await status(other.request_id, other.poll_token)).json(), { state: 'denied' })

  // Expired: ten minutes without a decision ends it.
  const late = (await ask(hostKey(), 'Old box', '203.0.113.9')).json()
  db.prepare('UPDATE host_requests SET expires=? WHERE id=?').run(Date.now() - 1, late.request_id)
  assert.deepEqual((await status(late.request_id, late.poll_token)).json(), { state: 'expired' })
  const lateApprove = await admin('/admin/host-requests/' + late.request_id + '/approve', {
    link: late.approve_url.split('#')[1],
    shown_code: late.code,
  })
  assert.equal(lateApprove.statusCode, 404)

  // At most three waiting requests from one address.
  for (let i = 0; i < 3; i++)
    assert.equal((await ask(hostKey(), 'Box ' + i, '198.51.100.4')).statusCode, 200)
  const fourth = await ask(hostKey(), 'Box 4', '198.51.100.4')
  assert.equal(fourth.statusCode, 429, fourth.body)
  assert.equal((await ask(hostKey(), 'Elsewhere', '198.51.100.5')).statusCode, 200)
})

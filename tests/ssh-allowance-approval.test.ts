import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { authenticator } from './authenticator.ts'

// The broker's own tests stand in for the owner's passkey. These run the whole service, so a standing allowance is set,
// raised or removed only with a fresh passkey approval bound to that exact change: an enrolled passkey alone is not one.
test('setting, raising or removing a standing allowance needs a fresh passkey approval for that exact change', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-allowance-'))
  const api = service(dir)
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
  const target = randomUUID(),
    other = randomUUID(),
    grant = randomUUID()
  const url = (id: string) => '/admin/ssh/targets/' + id + '/allowances'
  const send = (method: 'POST' | 'DELETE', path: string, payload?: object, proof?: string) =>
    api.inject({
      method,
      url: path,
      ...(payload ? { payload } : {}),
      headers: { cookie, ...(proof ? { 'openpassword-approval': proof } : {}) },
    })

  // With no passkey enrolled there is nothing to approve with, and the broker refuses.
  const none = await send('POST', url(target), { grant_id: grant, daily: 1 })
  assert.equal(none.statusCode, 403, none.body)
  assert.equal(none.json().code, 'ssh_passkey_required')

  const passkey = authenticator()
  db.prepare('INSERT INTO passkeys VALUES(?,?,?,?,?,?)').run(passkey.id, 'owner', 'handle', passkey.cose, 0, 'fixture')
  // A proof from a real assertion over the challenge the server handed out for one exact change.
  const prove = async (method: 'POST' | 'DELETE', path: string, payload?: object) => {
    const asked = await send(method, path, payload)
    assert.equal(asked.statusCode, 428, asked.body)
    const { approval } = asked.json()
    const answer = await api.inject({
      method: 'POST',
      url: '/profile/passkeys/approve',
      headers: { cookie },
      payload: { id: approval.id, response: passkey.assert(approval.options.challenge) },
    })
    assert.equal(answer.statusCode, 200, answer.body)
    return String(answer.json().proof)
  }

  // An enrolled passkey is not enough: without a fresh approval nothing reaches the broker.
  for (const [method, path, payload] of [
    ['POST', url(target), { grant_id: grant, daily: 1 }],
    ['POST', url(target), { grant_id: grant, daily: 50 }],
    ['DELETE', url(target) + '/' + grant, undefined],
  ] as const) {
    const r = await send(method, path, payload)
    assert.equal(r.statusCode, 428, method + ' ' + path + ' ' + r.body)
    assert.ok(r.json().approval?.id)
  }
  // An approval speaks for the change it was given for only: not a higher number, not another target.
  const small = await prove('POST', url(target), { grant_id: grant, daily: 1 })
  assert.equal((await send('POST', url(target), { grant_id: grant, daily: 50 }, small)).statusCode, 403)
  const here = await prove('POST', url(target), { grant_id: grant, daily: 50 })
  assert.equal((await send('POST', url(other), { grant_id: grant, daily: 50 }, here)).statusCode, 403)
  const removal = await prove('DELETE', url(target) + '/' + grant)
  assert.equal((await send('DELETE', url(other) + '/' + grant, undefined, removal)).statusCode, 403)
  // Each is good once: a proof spent on a refused attempt does not come back.
  assert.equal((await send('POST', url(target), { grant_id: grant, daily: 1 }, small)).statusCode, 403)
  // A matching approval reaches the broker, which then judges the change itself (here: no such target).
  const exact = await prove('POST', url(target), { grant_id: grant, daily: 50 })
  const reached = await send('POST', url(target), { grant_id: grant, daily: 50 }, exact)
  assert.equal(reached.statusCode, 404, reached.body)
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM ssh_allowances').get()!.n), 0)
})

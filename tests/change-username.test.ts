import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { service } from '../server/service.ts'

test('a username changes only with the current password, and never to one in use', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'username-'))
  const api = service(join(dir, 'vault'), 'http://localhost:3000')
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, cookie?: string) =>
    api.inject({ method: 'POST', url, payload, headers: { origin: 'http://localhost:3000', ...(cookie ? { cookie } : {}) } })
  const session = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0]
  const token = readFileSync(join(dir, 'vault', 'operator.token'), 'utf8').trim()
  const owner = session(await post('/admin/login', { token }))
  assert.equal((await post('/profile/password', { username: 'first', password: 'a-long-password' }, owner)).statusCode, 200)
  const invite = await post('/admin/members', { label: 'Reader', role: 'viewer' }, owner)
  const member = session(await post('/admin/login', { token: invite.json().token }))
  assert.equal((await post('/profile/password', { username: 'Reader', password: 'another-password' }, member)).statusCode, 200)
  const change = (username: string, current_password: string, cookie = owner) =>
    post('/profile/username', { username, current_password }, cookie)
  assert.equal((await change('second', 'wrong-password')).statusCode, 403)
  assert.equal((await change('reader', 'a-long-password')).statusCode, 409)
  assert.equal((await post('/profile/username', { username: 'Élodie', current_password: 'another-password' }, member)).statusCode, 200)
  for (const same of ['élodie', 'E\u0301LODIE']) assert.equal((await change(same, 'a-long-password')).statusCode, 409, same)
  for (const bad of ['', '   ', 'a\nb', 'x'.repeat(81)]) assert.notEqual((await change(bad, 'a-long-password')).statusCode, 200, bad)
  assert.equal((await change('second', 'a-long-password')).statusCode, 200)
  assert.notEqual((await post('/auth/password', { username: 'first', password: 'a-long-password' })).statusCode, 200)
  assert.equal((await post('/auth/password', { username: 'second', password: 'a-long-password' })).statusCode, 200)
  // Only the owner of the name may change the case of it.
  assert.equal((await change('Second', 'a-long-password')).statusCode, 200)
})

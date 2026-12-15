import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { service } from '../server/service.ts'

test('upgrade admission requires an owner session, same origin, and a single-use confirmation; helper remains held', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'settings-upgrade-'))
  const origin = 'http://localhost:3000'
  const api = service(dir, origin)
  t.after(async () => { await api.close(); rmSync(dir, { recursive: true, force: true }) })
  const login = await api.inject({ method: 'POST', url: '/admin/login', payload: { token: readFileSync(join(dir, 'operator.token'), 'utf8') } })
  const cookie = String(login.headers['set-cookie']).split(';')[0]
  const get = (c: string) => api.inject({ method: 'GET', url: '/admin/upgrade/challenge', headers: { cookie: c } })
  const post = (payload: unknown, headers: Record<string, string> = {}) => api.inject({ method: 'POST', url: '/admin/upgrade', payload, headers: { cookie, origin, ...headers } })
  assert.equal((await get('')).statusCode, 401)
  const challenge = (await get(cookie)).json().challenge
  assert.equal((await post({ challenge, confirm: true }, { origin: 'https://other.example' })).statusCode, 403)
  assert.equal((await post({ challenge, confirm: true, command: 'anything' })).statusCode, 422)
  assert.equal((await post({ challenge, confirm: true })).statusCode, 503)
  assert.equal((await post({ challenge, confirm: true })).statusCode, 403)
  const next = (await get(cookie)).json().challenge
  assert.notEqual(next, challenge)
  assert.equal((await post({ challenge: next, confirm: true }, { 'sec-fetch-site': 'cross-site' })).statusCode, 403)
})

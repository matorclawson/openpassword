import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { service } from '../server/service.ts'

test('the owner’s activity names an item by its title, and says nothing once it is deleted', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-activity-titles-')),
    api = service(dir)
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, cookie = '') => api.inject({ method: 'POST', url, payload, headers: { cookie } })
  const login = await post('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') })
  const owner = String(login.headers['set-cookie']).split(';')[0]
  const id = (await post('/admin/items', { title: 'deepgram', username: '', value: 'sk-1' }, owner)).json().id
  const events = async () => (await api.inject({ url: '/admin/activity', headers: { cookie: owner } })).json().events as { subject: string; subject_title?: string | null }[]
  assert.equal((await events()).find((e) => e.subject === id)?.subject_title, 'deepgram')
  assert.equal((await api.inject({ method: 'DELETE', url: '/admin/items/' + id, headers: { cookie: owner } })).statusCode, 200)
  const after = (await events()).filter((e) => e.subject === id)
  assert.ok(after.length >= 2 && after.every((e) => !e.subject_title), 'a deleted item has no title to show')
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { service } from '../server/service.ts'

test('a vault item is corrected in place, with versions, conflicts and an audit trail that holds no values', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-item-edit-')),
    api = service(dir)
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, cookie = '') =>
    api.inject({ method: 'POST', url, payload, headers: { cookie } })
  const login = async (token: string) =>
    String((await post('/admin/login', { token })).headers['set-cookie']).split(';')[0]
  const owner = await login(readFileSync(join(dir, 'operator.token'), 'utf8'))
  const viewer = await login(
    (await post('/admin/members', { role: 'viewer', label: 'Reader' }, owner)).json().token,
  )
  const { id } = (
    await post('/admin/items', { title: 'API key', username: 'ops', value: 'typo-value-1' }, owner)
  ).json()
  const reveal = async () => (await post('/admin/items/' + id + '/reveal', {}, owner)).json().value

  assert.equal((await post('/admin/items/' + id, { expected_version: 1, value: 'x' }, viewer)).statusCode, 403)
  assert.equal((await post('/admin/items/' + id, { expected_version: 1 }, owner)).statusCode, 422)
  const fixed = await post('/admin/items/' + id, { expected_version: 1, value: 'right-value-2' }, owner)
  assert.equal(fixed.statusCode, 200, fixed.body)
  assert.equal(fixed.json().version, 2)
  assert.equal(await reveal(), 'right-value-2')
  // A second editor holding the old version is refused and nothing changes.
  const stale = await post('/admin/items/' + id, { expected_version: 1, title: 'Renamed' }, owner)
  assert.equal(stale.statusCode, 409)
  assert.equal(await reveal(), 'right-value-2')
  assert.equal((await post('/admin/items/' + id, { expected_version: 2, title: 'Renamed' }, owner)).json().version, 3)
  assert.equal(await reveal(), 'right-value-2')
  assert.equal((await post('/admin/items/item_missing', { expected_version: 1, title: 'x' }, owner)).statusCode, 404)

  const history = await api.inject({ url: '/admin/items/' + id + '/history', headers: { cookie: owner } })
  const actions = history.json().map((e: { action: string }) => e.action)
  assert.ok(actions.includes('Vault item edited (value)') && actions.includes('Vault item edited (title)'), actions.join())
  assert.ok(!history.body.includes('typo-value-1') && !history.body.includes('right-value-2'))
})

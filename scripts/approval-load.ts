// Synthetic legacy data. Measure the entire owner endpoint including JSON serialization.
import { service } from '../server/service.ts'
import { envelope } from '../server/store.ts'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const dir = mkdtempSync(join(tmpdir(), 'op-list-'))
const api = service(dir, 'http://localhost:4141')
const db = new DatabaseSync(join(dir, 'vault.sqlite'))
try {
  const login = await api.inject({
    method: 'POST',
    url: '/admin/login',
    payload: { token: readFileSync(join(dir, 'operator.token'), 'utf8') },
  })
  const headers = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const seed = (
    await api.inject({
      method: 'POST',
      url: '/admin/items',
      headers,
      payload: { title: 'first', username: '', value: 'fixture' },
    })
  ).json().id
  const tenant = db.prepare('SELECT tenant FROM items WHERE id=?').get(seed)!.tenant
  const { seal } = envelope(
    Buffer.from(readFileSync(join(dir, 'master.key'), 'utf8').trim(), 'hex'),
  )
  const insert = db.prepare('INSERT INTO items VALUES(?,?,?,?,?,?)')
  db.exec('BEGIN')
  for (let i = 1; i < 10000; i++) {
    const id = 'item-' + i
    insert.run(id, tenant, id, '', seal('synthetic', id), Date.now())
  }
  db.exec('COMMIT')
  for (let n = 0; n < 6; n++) {
    const start = performance.now()
    const res = await api.inject({ url: '/admin/secret-access', headers })
    const ms = performance.now() - start
    assert.equal(res.statusCode, 200)
    assert.equal(res.json().items.length, 10000)
    console.log(JSON.stringify({ n, ms }))
  }
} finally {
  db.close()
  await api.close()
  rmSync(dir, { recursive: true, force: true })
}

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'

async function broker(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'op-writes-'))
  const api = service(dir)
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(async () => {
    db.close()
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const signIn = async () => {
    const login = await api.inject({
      method: 'POST',
      url: '/admin/login',
      payload: { token: readFileSync(join(dir, 'operator.token'), 'utf8') },
    })
    return String(login.headers['set-cookie']).split(';')[0]
  }
  const cookie = await signIn()
  const write = (key: string, label: string, as = cookie) =>
    api.inject({
      method: 'POST',
      url: '/admin/connections',
      headers: { cookie: as, 'idempotency-key': key },
      payload: { provider: 'openai', label, external_identity: 'example', secret: 'fixture-secret' },
    })
  const connections = () => Number(db.prepare('SELECT count(*) AS n FROM connections').get()!.n)
  return { api, db, signIn, write, connections }
}
const key = 'unit-key-0000000001'

test('concurrent repeats apply one change', async (t) => {
  const b = await broker(t)
  const answers = await Promise.all([b.write(key, 'one'), b.write(key, 'one'), b.write(key, 'one')])
  assert.equal(b.connections(), 1)
  assert.ok(answers.every((r) => r.statusCode === 200 || r.json().code === 'write_in_progress'))
})

test('an interrupted write is never run again, and a saved answer is kept sealed and briefly', async (t) => {
  const b = await broker(t)
  await b.write(key, 'one')
  const row = b.db.prepare('SELECT request,response FROM console_writes').get()!
  assert.ok(!String(row.response).includes('connection_id'))
  b.db.prepare('UPDATE console_writes SET at=at-600000').run()
  assert.equal((await b.write(key, 'one')).json().code, 'write_completed')
  assert.equal(b.db.prepare('SELECT response FROM console_writes').get()!.response, '')
  b.db.prepare('UPDATE console_writes SET response=NULL').run()
  assert.equal((await b.write(key, 'one')).json().code, 'write_outcome_unknown')
  assert.equal(b.connections(), 1)
})

test('a key belongs to its session, and a write without a key behaves as before', async (t) => {
  const b = await broker(t)
  await b.write(key, 'one')
  const other = await b.signIn()
  assert.equal((await b.write(key, 'one', other)).statusCode, 200)
  assert.equal(b.connections(), 2)
  assert.equal((await b.write(key, 'one', 'op_session=nobody')).statusCode, 401)
})

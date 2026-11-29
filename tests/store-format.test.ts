import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { store } from '../server/store.ts'

test('the broker refuses a damaged or newer record and creates no operator token', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-format-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  store(dir).db.close()
  const token = join(dir, 'operator.token')
  const change = (sql: string) => {
    const db = new DatabaseSync(join(dir, 'vault.sqlite'))
    db.exec(sql)
    db.close()
  }
  const table = 'DROP TABLE store_format;CREATE TABLE store_format(id,level,writer,written);'
  const row = (values: string) => table + 'INSERT INTO store_format VALUES(' + values + ')'
  rmSync(token)
  for (const [damage, code] of [
    [row("1,2,'0.0.0',1"), 'store_format_newer'],
    [row("1,1,'0.0.0',1),(2,1,'0.0.0',1"), 'store_format_unreadable'],
    [row("2,1,'0.0.0',1"), 'store_format_unreadable'],
    [row("1,'1','0.0.0',1"), 'store_format_unreadable'],
    [row("1,9223372036854775807,'0.0.0',1"), 'store_format_unreadable'],
    [row("1,1,'',1"), 'store_format_unreadable'],
    [row("1,1e300,'0.0.0',1"), 'store_format_unreadable'],
    ['DROP TABLE store_format;CREATE TABLE store_format(id,level)', 'store_format_unreadable'],
    [table, 'store_format_unreadable'],
  ]) {
    change(damage)
    assert.throws(() => store(dir), { code }, damage)
    assert.ok(!existsSync(token), damage)
  }
  change(row("1,1,'0.0.0',1"))
  store(dir).db.close()
  assert.ok(existsSync(token))
})

test('an unusable operator token is refused before the record is written', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-token-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  store(dir).db.close()
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(() => db.close())
  db.exec("UPDATE store_format SET writer='earlier'")
  writeFileSync(join(dir, 'operator.token'), 'unusable')
  assert.throws(() => store(dir), { code: 'operator_token_unusable' })
  assert.equal(db.prepare('SELECT writer FROM store_format').get()!.writer, 'earlier')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import {
  advance,
  open,
  abandon,
  carryRevocations,
  readJournal,
  writeJournal,
  reverseDependents,
  units,
  type Journal,
  type Ops,
} from '../deploy/return.ts'

const start: Journal = {
  newer: '0.5.0',
  older: '0.4.1',
  data: '/state',
  store: '/copy',
  aside: '/aside',
  hold: ['edge.service', 'idle.service'],
  restart: ['edge.service'],
  units: { older: ['old-broker', 'old-web'], newer: ['new-broker', 'new-web'] },
  step: 'begin',
}
// A model of the host. Any operation can be interrupted before it runs.
class Crash extends Error {}
function host() {
  const h = {
    journal: start as Journal | null, // null once finished
    data: 'newer',
    aside: null as string | null,
    release: '0.5.0',
    held: new Set<string>(),
    running: new Set([...units, 'edge.service']),
    calls: 0,
    crashAt: 0,
  }
  const tick = () => {
    if (++h.calls === h.crashAt) throw new Crash()
  }
  const ops: Ops = {
    save: (j) => (tick(), void (h.journal = j)),
    hold: (names) => (tick(), names.forEach((n) => h.held.add(n))),
    release: (names) => (tick(), names.forEach((n) => h.held.delete(n))),
    stop: (names) => (tick(), names.forEach((n) => h.running.delete(n))),
    start: (names) => {
      tick()
      for (const n of names) {
        assert.ok(!h.held.has(n), n + ' started while held')
        h.running.add(n)
      }
    },
    copyAside: () => {
      h.aside = 'partial'
      tick()
      assert.notEqual(h.data, 'older-restored', 'the aside copy must be of the newer state')
      h.aside = h.data
    },
    restore: (_data, copy) => {
      h.data = 'missing' // between the two renames
      tick()
      assert.equal(h.running.size, 0, 'restored under a running service')
      assert.ok(copy === '/copy' || h.aside === 'newer', 'restored from an incomplete aside copy')
      h.data = copy === '/copy' ? 'older-restored' : h.aside!
    },
    carry: () => {
      tick()
      assert.equal(h.data, 'older-restored')
      h.data = 'older-carried'
      const none: string[] = []
      return { grants: none, connections: none, members: none, hosts: none, apps: none, webhooks: none, codes: none, refresh: none, rotated: none }
    },
    activate: (version) => (tick(), void (h.release = version)),
    healthy: async (version) => {
      tick()
      assert.equal(h.release, version)
      assert.ok(
        version === '0.4.1' ? h.data === 'older-carried' : h.data === 'newer' || h.data === 'newer-written',
        'release and state disagree',
      )
    },
    report: () => tick(),
    finish: () => (tick(), void (h.journal = null)),
  }
  return { h, ops }
}
function isReturned(h: ReturnType<typeof host>['h']) {
  assert.equal(h.journal?.step, 'held')
  assert.equal(h.data, 'older-carried')
  assert.equal(h.aside, 'newer')
  assert.equal(h.release, '0.4.1')
  assert.deepEqual([...h.running].sort(), [...units].sort())
  assert.deepEqual([...h.held].sort(), ['edge.service', 'idle.service'])
}
async function interrupted(run: () => unknown) {
  try {
    await run()
    return false
  } catch (error) {
    if (!(error instanceof Crash)) throw error
    return true
  }
}

test('a return interrupted anywhere is completed by resume, with dependents held until open', async () => {
  for (let at = 1; ; at++) {
    const { h, ops } = host()
    h.crashAt = at
    const crashed = await interrupted(() => advance(h.journal!, ops))
    if (crashed) {
      assert.ok(!h.running.has('edge.service') || h.data === 'newer', 'traffic reached a restored vault')
      h.crashAt = 0
      await advance(h.journal!, ops)
    }
    h.crashAt = 0
    isReturned(h)
    open(h.journal!, ops)
    assert.ok(h.running.has('edge.service') && !h.running.has('idle.service'), 'only what ran is started again')
    assert.equal(h.held.size, 0)
    assert.equal(h.journal, null)
    if (!crashed) break
  }
})

test('open is refused until the return is complete', () => {
  const { ops } = host()
  for (const step of ['begin', 'copied', 'restored', 'switched', 'abandoning', 'reverted'] as const)
    assert.throws(() => open({ ...start, step }, ops), /not complete/)
})

test('once traffic is being opened there is no going back', async () => {
  for (let at = 1; ; at++) {
    const { h, ops } = host()
    await advance(h.journal!, ops)
    h.calls = 0
    h.crashAt = at
    const crashed = await interrupted(() => open(h.journal!, ops))
    h.crashAt = 0
    if (!crashed) break
    if (h.journal!.step === 'opening') {
      await assert.rejects(abandon(h.journal!, ops), /would discard/)
      await assert.rejects(advance(h.journal!, ops), /run open again/)
    } else assert.ok(!h.running.has('edge.service'), 'traffic before it was recorded')
    open(h.journal!, ops)
    assert.equal(h.journal, null)
    assert.equal(h.data, 'older-carried')
  }
})

test('the journal and the updater fence are one file', () => {
  const text = writeJournal(start)
  assert.throws(() => JSON.parse(text), 'the updater must not be able to read it as its own journal')
  assert.deepEqual(readJournal(text), start)
  assert.equal(readJournal(null), null)
  assert.throws(() => readJournal('{"version":"0.4.1"}'), /unfinished/)
})

test('every unit that stops with ours is held, running or not', () => {
  const graph: Record<string, string> = {
    'openpassword-web.service': 'ActiveState=active\nRequiredBy=edge.service idle.service\nBoundBy=',
    'edge.service': 'RequiredBy=\nBoundBy=tunnel.service',
  }
  assert.deepEqual(
    reverseDependents(units, (unit) => graph[unit] ?? 'RequiredBy=').sort(),
    ['edge.service', 'idle.service', 'tunnel.service'],
  )
})

test('abandon from any point puts the newer release and state back, and survives its own interruption', async () => {
  // Stop a return after `reached` operations, then interrupt the abandon at each of its own.
  for (let reached = 1; ; reached++) {
    let returned = false
    for (let at = 1; ; at++) {
      const { h, ops } = host()
      h.crashAt = reached
      returned = !(await interrupted(() => advance(h.journal!, ops)))
      h.calls = 0
      h.crashAt = at
      const crashed = await interrupted(() => abandon(h.journal!, ops))
      let written = false
      if (crashed) {
        if (h.journal?.step === 'abandoning' || h.journal?.step === 'reverted')
          await assert.rejects(advance(h.journal, ops), /run abandon again/)
        // Once the newer release has started it may take writes, which a repeat must keep.
        if (h.release === '0.5.0' && h.journal?.step === 'reverted' && units.every((u) => h.running.has(u))) {
          h.data = 'newer-written'
          written = true
        }
        h.crashAt = 0
        if (h.journal) await abandon(h.journal, ops)
      }
      assert.equal(h.data, written ? 'newer-written' : 'newer')
      assert.equal(h.release, '0.5.0')
      // An abandon of a return that never stopped anything leaves the idle unit as it was.
      assert.ok(h.running.has('edge.service') && units.every((u) => h.running.has(u)))
      assert.ok(!h.running.has('idle.service'))
      assert.equal(h.held.size, 0)
      if (!crashed) break
    }
    if (returned) break
  }
})

test('revocations made after the copy are applied to the restored vault, and sessions end', (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'op-return-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const vault = (name: string, rows: string) => {
    fs.mkdirSync(join(dir, name))
    const db = new DatabaseSync(join(dir, name, 'vault.sqlite'))
    db.exec(
      'CREATE TABLE grants(id TEXT PRIMARY KEY,active INTEGER);CREATE TABLE connections(id TEXT PRIMARY KEY,active INTEGER,revision INTEGER);' +
        'CREATE TABLE members(id TEXT PRIMARY KEY,active INTEGER);CREATE TABLE cli_hosts(id TEXT PRIMARY KEY,revoked INTEGER,ticket TEXT);' +
        'CREATE TABLE delegation_apps(id TEXT PRIMARY KEY,active INTEGER,version INTEGER);' +
        'CREATE TABLE delegation_codes(hash TEXT PRIMARY KEY,used INTEGER,revoked INTEGER);' +
        'CREATE TABLE delegation_refresh(hash TEXT PRIMARY KEY,used INTEGER);' +
        'CREATE TABLE webhook_sites(id TEXT PRIMARY KEY,active INTEGER,secret TEXT);' +
        'CREATE TABLE pairs(id TEXT PRIMARY KEY,grant_id TEXT);CREATE TABLE intake_tickets(id TEXT PRIMARY KEY);' +
        'CREATE TABLE host_pairs(pair TEXT PRIMARY KEY REFERENCES pairs(id) ON DELETE CASCADE,host TEXT);' +
        'CREATE TABLE pk_attempts(id TEXT PRIMARY KEY);CREATE TABLE private_deposits(ticket TEXT PRIMARY KEY);' +
        'CREATE TABLE setup_ticket(id INTEGER PRIMARY KEY,expires INTEGER);' +
        'CREATE TABLE sessions(token TEXT PRIMARY KEY);' +
        rows,
    )
    db.close()
    return join(dir, name)
  }
  const restored = vault(
    'restored',
    "INSERT INTO grants VALUES('kept',1),('revoked',1),('gone',1),('already',0);" +
      "INSERT INTO connections VALUES('same',1,1),('removed',1,1),('rotated',1,1);" +
      "INSERT INTO members VALUES('stays',1),('left',1);INSERT INTO cli_hosts VALUES('ok',0,'unused'),('lost',0,NULL);" +
      "INSERT INTO delegation_apps VALUES('app',1,1),('off',1,1);INSERT INTO delegation_codes VALUES('live',0,0),('spent',0,0),('cut',1,0);" +
      "INSERT INTO delegation_refresh VALUES('fresh',0),('rolled',0);INSERT INTO webhook_sites VALUES('hook',1,'s1'),('dead',1,'s2');" +
      "INSERT INTO pairs VALUES('waiting',NULL),('approved','kept');INSERT INTO host_pairs VALUES('waiting','ok'),('approved','ok');" +
      "INSERT INTO intake_tickets VALUES('t');INSERT INTO pk_attempts VALUES('a');INSERT INTO private_deposits VALUES('d');" +
      "INSERT INTO setup_ticket VALUES(1,9999);INSERT INTO sessions VALUES('old')",
  )
  const aside = vault(
    'aside',
    "INSERT INTO grants VALUES('kept',1),('revoked',0),('already',1),('later',1);" +
      "INSERT INTO connections VALUES('same',1,1),('removed',0,1),('rotated',1,2);" +
      "INSERT INTO members VALUES('stays',1),('left',0);INSERT INTO cli_hosts VALUES('ok',0,NULL),('lost',1,NULL);" +
      "INSERT INTO delegation_apps VALUES('app',1,1),('off',0,2);INSERT INTO delegation_codes VALUES('live',0,0),('spent',1,0),('cut',1,1);" +
      "INSERT INTO delegation_refresh VALUES('fresh',0),('rolled',1);INSERT INTO webhook_sites VALUES('hook',1,'s1'),('dead',0,'')",
  )
  const before = fs.readFileSync(join(aside, 'vault.sqlite'))
  assert.deepEqual(carryRevocations(restored, aside), {
    grants: ['revoked', 'gone'],
    connections: ['removed'],
    members: ['left'],
    hosts: ['lost'],
    apps: ['off'],
    webhooks: ['dead'],
    codes: ['cut', 'spent'],
    refresh: ['rolled'],
    rotated: ['rotated'],
  })
  assert.deepEqual(fs.readFileSync(join(aside, 'vault.sqlite')), before)
  assert.deepEqual(fs.readdirSync(dir).sort(), ['aside', 'restored'])
  const db = new DatabaseSync(join(restored, 'vault.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const ids = (sql: string) => db.prepare(sql).all().map((r) => r.id)
  // Nothing is switched back on: a grant that was already off stays off.
  assert.deepEqual(ids('SELECT id FROM grants WHERE active=1'), ['kept'])
  assert.deepEqual(ids('SELECT id FROM members WHERE active=1'), ['stays'])
  assert.deepEqual(ids('SELECT id FROM cli_hosts WHERE revoked=0'), ['ok'])
  assert.deepEqual(ids('SELECT id FROM delegation_apps WHERE active=1'), ['app'])
  assert.deepEqual(ids("SELECT id FROM webhook_sites WHERE secret<>''"), ['hook'])
  assert.deepEqual(ids('SELECT hash AS id FROM delegation_codes WHERE used=0 AND revoked=0'), ['live'])
  assert.deepEqual(ids('SELECT hash AS id FROM delegation_refresh WHERE used=0'), ['fresh'])
  assert.deepEqual(ids('SELECT id FROM cli_hosts WHERE ticket IS NOT NULL'), [])
  assert.equal(db.prepare('SELECT expires AS n FROM setup_ticket').get()!.n, 0)
  // Pairings go, approved ones included; the grant an approval made stays.
  for (const table of ['sessions', 'intake_tickets', 'pairs', 'host_pairs', 'pk_attempts', 'private_deposits'])
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get()!.n, 0)
})

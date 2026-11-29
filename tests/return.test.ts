import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { advance, open, abandon, carryRevocations, units, type Journal, type Ops } from '../deploy/return.ts'

const start: Journal = {
  newer: '0.5.0',
  older: '0.4.1',
  data: '/state',
  store: '/copy',
  aside: '/aside',
  dependents: ['edge.service'],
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
      return { grants: [], connections: [], members: [], hosts: [], rotated: [] }
    },
    activate: (version) => (tick(), void (h.release = version)),
    healthy: async (version) => {
      tick()
      assert.equal(h.release, version)
      assert.equal(h.data, version === '0.4.1' ? 'older-carried' : 'newer', 'release and state disagree')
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
  assert.deepEqual([...h.held], ['edge.service'])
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
    assert.ok(h.running.has('edge.service'))
    assert.equal(h.held.size, 0)
    assert.equal(h.journal, null)
    if (!crashed) break
  }
})

test('open is refused until the return is complete', () => {
  const { ops } = host()
  for (const step of ['begin', 'copied', 'restored', 'switched', 'abandoning'] as const)
    assert.throws(() => open({ ...start, step }, ops), /not complete/)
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
      if (crashed) {
        if (h.journal?.step === 'abandoning') await assert.rejects(advance(h.journal, ops), /run abandon again/)
        h.crashAt = 0
        if (h.journal) await abandon(h.journal, ops)
      }
      assert.equal(h.data, 'newer')
      assert.equal(h.release, '0.5.0')
      assert.ok(h.running.has('edge.service') && units.every((u) => h.running.has(u)))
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
        'CREATE TABLE members(id TEXT PRIMARY KEY,active INTEGER);CREATE TABLE cli_hosts(id TEXT PRIMARY KEY,revoked INTEGER);' +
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
      "INSERT INTO members VALUES('stays',1),('left',1);INSERT INTO cli_hosts VALUES('ok',0),('lost',0);" +
      "INSERT INTO sessions VALUES('old')",
  )
  const aside = vault(
    'aside',
    "INSERT INTO grants VALUES('kept',1),('revoked',0),('already',1),('later',1);" +
      "INSERT INTO connections VALUES('same',1,1),('removed',0,1),('rotated',1,2);" +
      "INSERT INTO members VALUES('stays',1),('left',0);INSERT INTO cli_hosts VALUES('ok',0),('lost',1)",
  )
  const before = fs.readFileSync(join(aside, 'vault.sqlite'))
  assert.deepEqual(carryRevocations(restored, aside), {
    grants: ['revoked', 'gone'],
    connections: ['removed'],
    members: ['left'],
    hosts: ['lost'],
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
  assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get()!.n, 0)
})

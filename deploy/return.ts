// Returns an installation to the release it ran before the last upgrade, together with the vault copy taken then.
// Everything written since is discarded. Revocations made since are applied to the restored copy before the older
// release starts, console sessions are ended, and units that depend on the console stay held until `open`.
// Run on the broker host as root, under the updater's lock, with the newer release's bundled Node. See
// docs/engine-operations.md.
//   return.ts begin NEWER OLDER | resume | open | abandon
import * as fs from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

export const units = ['openpassword-broker.service', 'openpassword-web.service']
export type Step = 'begin' | 'copied' | 'restored' | 'switched' | 'held' | 'abandoning'
export type Journal = {
  newer: string
  older: string
  data: string // the live state directory
  store: string // the vault copy taken before the upgrade
  aside: string // where the state from before this return is kept
  dependents: string[]
  units: { older: string[]; newer: string[] }
  step: Step
}
export type Carried = {
  grants: string[]
  connections: string[]
  members: string[]
  hosts: string[]
  rotated: string[]
}
export type Ops = {
  save: (journal: Journal) => void
  hold: (units: string[]) => void // such a unit does not start, now or after a reboot
  release: (units: string[]) => void
  stop: (units: string[]) => void
  start: (units: string[]) => void
  copyAside: (data: string, aside: string) => void
  restore: (data: string, copy: string) => void
  carry: (data: string, aside: string) => Carried
  activate: (version: string, units: string[]) => void
  healthy: (version: string) => Promise<void>
  report: (carried: Carried, aside: string) => void
  finish: () => void // removes the journal and lets the updater run again
}
const everything = (j: Journal) => [...j.dependents, units[1], units[0]]

// Takes a return from wherever it stopped to the older release running with its dependents held. Every step can be
// repeated: the journal moves on only after the step is done.
export async function advance(journal: Journal, ops: Ops) {
  if (journal.step === 'abandoning') throw Error('An abandon was started: run abandon again')
  let j = journal
  const reach = (step: Step) => ops.save((j = { ...j, step }))
  if (j.step === 'held') return j
  ops.hold([...units, ...j.dependents])
  ops.stop(everything(j))
  if (j.step === 'begin') {
    // The live directory is untouched until this step is recorded, so a partial copy is simply taken again.
    ops.copyAside(j.data, j.aside)
    reach('copied')
  }
  if (j.step === 'copied') {
    // Restoring again before carrying again gives the same result: the copy and the aside are never written.
    ops.restore(j.data, j.store)
    ops.report(ops.carry(j.data, j.aside), j.aside)
    reach('restored')
  }
  if (j.step === 'restored') {
    ops.activate(j.older, j.units.older)
    reach('switched')
  }
  ops.release(units)
  ops.start(units)
  await ops.healthy(j.older)
  reach('held')
  return j
}
// Lets traffic back, once the operator has reconciled what the restored vault allows.
export function open(j: Journal, ops: Ops) {
  if (j.step !== 'held') throw Error('The return is not complete: run resume first')
  ops.release(j.dependents)
  if (j.dependents.length) ops.start(j.dependents)
  ops.finish()
}
// Goes back to the newer release with the state it had when the return began.
export async function abandon(j: Journal, ops: Ops) {
  ops.hold([...units, ...j.dependents])
  ops.stop(everything(j))
  // Before `copied` the live directory was never touched. Afterwards it is put back from the aside copy, and the
  // journal says so first: a resume must not go on to start the older release on the newer state.
  if (j.step !== 'begin') {
    ops.save({ ...j, step: 'abandoning' })
    ops.restore(j.data, j.aside)
  }
  ops.activate(j.newer, j.units.newer)
  ops.release([...units, ...j.dependents])
  ops.start(units)
  await ops.healthy(j.newer)
  if (j.dependents.length) ops.start(j.dependents)
  ops.finish()
}

type Row = Record<string, unknown>
// Applies to the restored vault what was taken away after the copy was made. `before` is read from a scratch copy.
export function carryRevocations(restored: string, before: string): Carried {
  const scratch = fs.mkdtempSync(before + '.read-')
  let newer: DatabaseSync | undefined, older: DatabaseSync | undefined
  try {
    for (const name of fs.readdirSync(before))
      if (name.startsWith('vault.sqlite')) fs.copyFileSync(join(before, name), join(scratch, name))
    newer = new DatabaseSync(join(scratch, 'vault.sqlite'))
    older = new DatabaseSync(join(restored, 'vault.sqlite'))
    const has = (db: DatabaseSync, table: string) =>
      !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
    const rows = (db: DatabaseSync, table: string) =>
      has(db, table) ? (db.prepare('SELECT * FROM ' + table).all() as Row[]) : []
    // Ids live in the restored copy that the newer state no longer allows, missing rows included.
    const taken = (table: string, live: (row: Row) => boolean, sql: string) => {
      const now = new Map(rows(newer!, table).map((row) => [row.id, row]))
      const gone = rows(older!, table).filter((row) => {
        const current = now.get(row.id)
        return live(row) && !(current && live(current))
      })
      for (const row of gone) older!.prepare(sql).run(String(row.id))
      return gone.map((row) => String(row.id))
    }
    older.exec('BEGIN IMMEDIATE')
    const carried: Carried = {
      grants: taken('grants', (r) => !!r.active, 'UPDATE grants SET active=0 WHERE id=?'),
      connections: taken('connections', (r) => !!r.active, 'UPDATE connections SET active=0 WHERE id=?'),
      members: taken('members', (r) => !!r.active, 'UPDATE members SET active=0 WHERE id=?'),
      hosts: taken('cli_hosts', (r) => !r.revoked, 'UPDATE cli_hosts SET revoked=1 WHERE id=?'),
      rotated: [],
    }
    const revisions = new Map(rows(newer, 'connections').map((r) => [r.id, r.revision]))
    carried.rotated = rows(older, 'connections')
      .filter((r) => !!r.active && revisions.get(r.id) !== r.revision)
      .map((r) => String(r.id))
    // A session signed out since the copy was made must not work again, and which ones were cannot be told apart.
    for (const table of ['sessions', 'session_members'])
      if (has(older, table)) older.exec('DELETE FROM ' + table)
    older.exec('COMMIT')
    return carried
  } finally {
    newer?.close()
    older?.close()
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

const root = '/opt/openpassword'
const state = join(root, 'upgrade-state')
const journalFile = join(state, 'return.json')
// The updater parses this file before it does anything, so this text makes every installed updater refuse to run.
const updaterFence = join(state, 'pending.json')
const fenceText = 'A return is in progress. Finish it with return.ts (resume, open or abandon).\n'
const holdName = 'openpassword-return.conf'
function atomic(file: string, content: string, mode: number) {
  const temp = file + '.' + randomUUID()
  const fd = fs.openSync(temp, 'wx', mode)
  try {
    fs.writeFileSync(fd, content)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(temp, file)
  const dir = fs.openSync(dirname(file), 'r')
  try {
    fs.fsyncSync(dir)
  } finally {
    fs.closeSync(dir)
  }
}
const systemctl = (...args: string[]) => execFileSync('systemctl', args, { encoding: 'utf8' }).trim()
const ensure: (ok: unknown, why: string) => asserts ok = (ok, why) => {
  if (!ok) throw Error(why)
}
async function main() {
  const [command, newer, older] = process.argv.slice(2)
  ensure(
    ['begin', 'resume', 'open', 'abandon'].includes(command),
    'Usage: return.ts begin NEWER OLDER | resume | open | abandon',
  )
  ensure(process.getuid?.() === 0, 'Run as root')
  const journal: Journal | null = fs.existsSync(journalFile)
    ? JSON.parse(fs.readFileSync(journalFile, 'utf8'))
    : null
  const release = journal?.newer ?? newer
  ensure(/^\d+\.\d+\.\d+$/.test(release ?? ''), 'No return is in progress: use begin NEWER OLDER')
  const updater = await import(pathToFileURL(join(root, 'releases', release, 'deploy/upgrade.ts')).href)
  const ops: Ops = {
    save: (j) => atomic(journalFile, JSON.stringify(j), 0o600),
    hold: (names) => {
      for (const name of names) {
        const dir = join('/etc/systemd/system', name + '.d')
        fs.mkdirSync(dir, { recursive: true, mode: 0o755 })
        // The root directory always exists, so this condition never holds.
        atomic(join(dir, holdName), '[Unit]\nConditionPathExists=!/\n', 0o644)
      }
      systemctl('daemon-reload')
    },
    release: (names) => {
      for (const name of names) fs.rmSync(join('/etc/systemd/system', name + '.d', holdName), { force: true })
      systemctl('daemon-reload')
    },
    stop: (names) => {
      for (const name of names)
        if (systemctl('show', '-p', 'LoadState', '--value', '--', name) !== 'not-found') systemctl('stop', '--', name)
    },
    start: (names) => {
      // A unit that failed repeatedly before a resume would otherwise refuse to start at all.
      for (const name of names)
        try {
          systemctl('reset-failed', '--', name)
        } catch {}
      systemctl('start', '--', ...names)
    },
    copyAside: (data, aside) => {
      fs.rmSync(aside, { recursive: true, force: true })
      updater.snapshotStore(data, aside)
      console.log('Current state copied aside: ' + aside)
    },
    restore: (data, copy) => updater.restoreStore(data, copy),
    carry: (data, aside) => {
      const carried = carryRevocations(data, aside)
      // SQLite ran as root: anything it left must belong to the broker's identity, like the rest.
      const owner = fs.statSync(data)
      for (const name of fs.readdirSync(data)) fs.chownSync(join(data, name), owner.uid, owner.gid)
      return carried
    },
    activate: (version, texts) => {
      const link = join(root, 'current'),
        next = link + '.return'
      fs.rmSync(next, { force: true })
      fs.symlinkSync(join(root, 'releases', version), next)
      fs.renameSync(next, link)
      units.forEach((unit, i) => atomic(join('/etc/systemd/system', unit), texts[i], 0o644))
      systemctl('daemon-reload')
    },
    healthy: async (version) => {
      const end = Date.now() + 40000
      while (Date.now() < end) {
        try {
          const r = await fetch('http://127.0.0.1:3000/api/health', { signal: AbortSignal.timeout(2500) })
          const pid = systemctl('show', '-p', 'MainPID', '--value', units[0])
          if (
            r.ok &&
            (await r.json()).status === 'ok' &&
            fs.realpathSync('/proc/' + pid + '/cwd') === join(root, 'releases', version)
          )
            return
        } catch {}
        await sleep(300)
      }
      throw Error(version + ' did not become healthy. Fix the cause and run resume, or run abandon.')
    },
    report: (carried, aside) => {
      atomic(aside + '.carried.json', JSON.stringify(carried), 0o600)
      console.log('This list is also in ' + aside + '.carried.json')
      console.log('Console sessions ended. Revoked again in the restored vault:')
      for (const kind of ['grants', 'connections', 'members', 'hosts'] as const)
        console.log('  ' + kind + ': ' + (carried[kind].join(' ') || 'none'))
      console.log('Connections whose credential was replaced since, now using the old one: ' + (carried.rotated.join(' ') || 'none'))
    },
    finish: () => {
      fs.rmSync(journalFile, { force: true })
      fs.rmSync(updaterFence, { force: true })
    },
  }
  if (command === 'begin') {
    ensure(!journal, 'A return is already in progress: use resume, open or abandon')
    ensure(/^\d+\.\d+\.\d+$/.test(older ?? '') && older !== newer, 'Give two different versions: NEWER OLDER')
    ensure(!fs.existsSync(updaterFence), 'An activation is unfinished: run upgrade.sh --recover first')
    ensure(basename(fs.realpathSync(join(root, 'current'))) === newer, 'The active release is not ' + newer)
    const previous = JSON.parse(fs.readFileSync(join(state, 'previous.json'), 'utf8'))
    ensure(previous.version === older, 'The recorded previous release is ' + previous.version + ', not ' + older)
    ensure(previous.store && fs.existsSync(previous.store), 'No vault copy from before the upgrade is recorded')
    ensure(fs.existsSync(join(root, 'releases', older, 'node/bin/node')), 'Release ' + older + ' is not installed')
    const whole = (texts: unknown): texts is string[] =>
      Array.isArray(texts) && texts.length === units.length && texts.every((t) => typeof t === 'string' && t.length > 0)
    ensure(whole(previous.units), 'The recorded unit files are incomplete')
    const current = units.map((u) => fs.readFileSync(join('/etc/systemd/system', u), 'utf8'))
    ensure(whole(current), 'The installed unit files are incomplete')
    const data = updater.resolveDataDir()
    ensure(data, 'The state directory is missing')
    const digest = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    if (digest(join(data, 'master.key')) !== digest(join(previous.store, 'master.key')))
      console.log(
        'The master key file changed since the upgrade. The older release needs the wrapping key that matches the copy.',
      )
    const show = (unit: string) =>
      systemctl(
        'show',
        ...['ActiveState', 'RequiredBy', 'RequisiteOf', 'BoundBy', 'ConsistsOf', 'PropagatesStopTo'].flatMap((p) => ['-p', p]),
        '--',
        unit,
      )
    const started: Journal = {
      newer,
      older,
      data,
      store: previous.store,
      aside: join(state, 'return-' + new Date().toISOString().replace(/[:.]/g, '-')),
      dependents: updater.dependentsOf(units, show),
      units: { older: previous.units, newer: current },
      step: 'begin',
    }
    // The journal comes first: with it present, every later interruption is picked up by resume or abandon.
    ops.save(started)
    atomic(updaterFence, fenceText, 0o600)
    await advance(started, ops)
  } else {
    ensure(journal, 'No return is in progress')
    atomic(updaterFence, fenceText, 0o600)
    if (command === 'open') {
      open(journal, ops)
      return console.log('Open. Running ' + journal.older + '.')
    }
    if (command === 'abandon') {
      await abandon(journal, ops)
      return console.log('Running ' + journal.newer + ' with the state from before the return.')
    }
    await advance(journal, ops)
  }
  const now: Journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'))
  console.log('Running ' + now.older + '. Held until `open`: ' + (now.dependents.join(' ') || 'no dependent unit'))
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => {
    console.error(e.message)
    process.exitCode = 1
  })

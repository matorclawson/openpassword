// Returns an installation to the release it ran before the last upgrade, together with the vault copy taken then.
// Everything written since is discarded. Revocations made since are applied to the restored copy before the older
// release starts, sessions and one-time tickets are ended, and units that depend on the console stay held until `open`.
// Run on the broker host as root, under the updater's lock, with the newer release's bundled Node. See
// docs/engine-operations.md.
//   return.ts begin NEWER OLDER | resume | open | abandon
import * as fs from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

export const units = ['openpassword-broker.service', 'openpassword-web.service']
// `opening`: traffic may have reached the older release, so there is no going back. `abandoning`: the newer state is
// being put back. `reverted`: it is back, and may since have taken writes, so it is never restored again.
export type Step =
  | 'begin'
  | 'copied'
  | 'restored'
  | 'switched'
  | 'held'
  | 'opening'
  | 'abandoning'
  | 'reverted'
export type Journal = {
  newer: string
  older: string
  data: string // the live state directory
  store: string // the vault copy taken before the upgrade
  aside: string // where the state from before this return is kept
  hold: string[] // every unit that systemd would stop with ours, running or not
  restart: string[] // those that were running
  units: { older: string[]; newer: string[] }
  step: Step
}
export type Carried = {
  grants: string[]
  connections: string[]
  members: string[]
  hosts: string[]
  apps: string[]
  webhooks: string[]
  codes: string[]
  refresh: string[]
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
  finish: () => void // removes the journal, which lets the updater run again
}
const everything = (j: Journal) => [...j.hold, units[1], units[0]]

// Takes a return from wherever it stopped to the older release running with the other units held. Every step can be
// repeated: the journal moves on only after the step is done.
export async function advance(journal: Journal, ops: Ops) {
  if (journal.step === 'abandoning' || journal.step === 'reverted')
    throw Error('An abandon was started: run abandon again')
  if (journal.step === 'opening') throw Error('Traffic is being opened: run open again')
  let j = journal
  const reach = (step: Step) => ops.save((j = { ...j, step }))
  if (j.step === 'held') return j
  ops.hold([...units, ...j.hold])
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
  if (j.step !== 'held' && j.step !== 'opening') throw Error('The return is not complete: run resume first')
  // Recorded before anything can reach the older release.
  ops.save({ ...j, step: 'opening' })
  ops.release(j.hold)
  if (j.restart.length) ops.start(j.restart)
  ops.finish()
}
// Goes back to the newer release with the state it had when the return began.
export async function abandon(j: Journal, ops: Ops) {
  if (j.step === 'opening')
    throw Error('The older release may have accepted writes since open: abandon would discard them. Run open again.')
  ops.hold([...units, ...j.hold])
  ops.stop(everything(j))
  if (j.step !== 'reverted') {
    // Before `copied` the live directory was never touched. Afterwards it is put back from the aside copy, and the
    // journal says so first: a resume must not go on to start the older release on the newer state.
    if (j.step !== 'begin') {
      ops.save({ ...j, step: 'abandoning' })
      ops.restore(j.data, j.aside)
    }
    ops.save({ ...j, step: 'reverted' })
  }
  ops.activate(j.newer, j.units.newer)
  ops.release([...units, ...j.hold])
  ops.start(units)
  await ops.healthy(j.newer)
  if (j.restart.length) ops.start(j.restart)
  ops.finish()
}
// The relations along which systemd carries a stop, the same the updater follows.
const carriers = ['RequiredBy', 'RequisiteOf', 'BoundBy', 'ConsistsOf', 'PropagatesStopTo']
export function reverseDependents(roots: string[], show: (unit: string) => string) {
  const seen = new Set(roots),
    queue = [...roots]
  for (let unit = queue.shift(); unit; unit = queue.shift())
    for (const line of show(unit).split('\n')) {
      const at = line.indexOf('=')
      if (!carriers.includes(line.slice(0, at))) continue
      for (const next of line.slice(at + 1).split(/\s+/).filter(Boolean))
        if (!seen.has(next)) {
          seen.add(next)
          queue.push(next)
        }
    }
  return [...seen].filter((unit) => !roots.includes(unit))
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
    // Takes away in the restored vault what the newer state no longer allows, missing rows included.
    const taken = (table: string, key: string, live: (row: Row) => boolean, sql: string) => {
      const now = new Map(rows(newer!, table).map((row) => [row[key], row]))
      const gone = rows(older!, table).filter((row) => {
        const current = now.get(row[key])
        return live(row) && !(current && live(current))
      })
      for (const row of gone) older!.prepare(sql).run(String(row[key]))
      return gone.map((row) => String(row[key]))
    }
    const active = (r: Row) => !!r.active
    older.exec('BEGIN IMMEDIATE')
    const carried: Carried = {
      grants: taken('grants', 'id', active, 'UPDATE grants SET active=0 WHERE id=?'),
      connections: taken('connections', 'id', active, 'UPDATE connections SET active=0 WHERE id=?'),
      members: taken('members', 'id', active, 'UPDATE members SET active=0 WHERE id=?'),
      hosts: taken('cli_hosts', 'id', (r) => !r.revoked, 'UPDATE cli_hosts SET revoked=1 WHERE id=?'),
      apps: taken('delegation_apps', 'id', active, 'UPDATE delegation_apps SET active=0,version=version+1 WHERE id=?'),
      webhooks: taken('webhook_sites', 'id', active, "UPDATE webhook_sites SET active=0,secret='' WHERE id=?"),
      codes: [
        ...taken('delegation_codes', 'hash', (r) => !r.revoked, 'UPDATE delegation_codes SET revoked=1 WHERE hash=?'),
        ...taken('delegation_codes', 'hash', (r) => !r.used, 'UPDATE delegation_codes SET used=1 WHERE hash=?'),
      ],
      refresh: taken('delegation_refresh', 'hash', (r) => !r.used, 'UPDATE delegation_refresh SET used=1 WHERE hash=?'),
      rotated: [],
    }
    const revisions = new Map(rows(newer, 'connections').map((r) => [r.id, r.revision]))
    carried.rotated = rows(older, 'connections')
      .filter((r) => !!r.active && revisions.get(r.id) !== r.revision)
      .map((r) => String(r.id))
    // A session signed out, or a one-time ticket used, since the copy was made must not work again. Which ones they
    // were cannot always be told apart, so all of them end.
    const end = (table: string, sql: string) => has(older!, table) && older!.exec(sql)
    if (has(older, 'cli_hosts')) older.exec('UPDATE cli_hosts SET ticket=NULL')
    end('setup_ticket', 'UPDATE setup_ticket SET expires=0')
    // A pairing row, approved or not, is one still waiting to be redeemed: the grant itself is a row of its own.
    for (const table of [
      'host_pairs',
      'pairs',
      'pk_attempts',
      'private_deposits',
      'sessions',
      'session_members',
      'pair_receipts',
      'intake_tickets',
      'oauth_states',
      'signin_attempts',
      'delegation_attempts',
      'delegation_scopes',
      'uploads',
    ])
      end(table, 'DELETE FROM ' + table)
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
// The journal lives where the updater keeps its own. The updater parses that file before it does anything, so the first
// line, which is not JSON, makes every installed updater refuse to run: one atomic file is both record and fence.
const journalFile = join(state, 'pending.json')
const header = 'RETURN IN PROGRESS: finish it with return.ts (resume, open or abandon).\n'
export const writeJournal = (j: Journal) => header + JSON.stringify(j)
export function readJournal(text: string | null): Journal | null {
  if (text === null) return null
  if (!text.startsWith(header)) throw Error('An activation is unfinished: run upgrade.sh --recover first')
  return JSON.parse(text.slice(header.length))
}
const holdName = 'openpassword-return.conf'
function syncDir(path: string) {
  const dir = fs.openSync(path, 'r')
  try {
    fs.fsyncSync(dir)
  } finally {
    fs.closeSync(dir)
  }
}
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
  syncDir(dirname(file))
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
  const read = () => readJournal(fs.existsSync(journalFile) ? fs.readFileSync(journalFile, 'utf8') : null)
  const journal = read()
  const release = journal?.newer ?? newer
  ensure(/^\d+\.\d+\.\d+$/.test(release ?? ''), 'No return is in progress: use begin NEWER OLDER')
  const updater = await import(pathToFileURL(join(root, 'releases', release, 'deploy/upgrade.ts')).href)
  const ops: Ops = {
    save: (j) => atomic(journalFile, writeJournal(j), 0o600),
    hold: (names) => {
      for (const name of names) {
        const dir = join('/etc/systemd/system', name + '.d')
        fs.mkdirSync(dir, { recursive: true, mode: 0o755 })
        syncDir(dirname(dir))
        // The root directory always exists, so this condition never holds.
        atomic(join(dir, holdName), '[Unit]\nConditionPathExists=!/\n', 0o644)
      }
      systemctl('daemon-reload')
    },
    release: (names) => {
      for (const name of names) {
        const dir = join('/etc/systemd/system', name + '.d')
        if (!fs.existsSync(dir)) continue
        fs.rmSync(join(dir, holdName), { force: true })
        // Gone for good before the journal can be: a hold must not outlive the record of it.
        syncDir(dir)
      }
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
      // On disk before the journal says the release was switched.
      syncDir(root)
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
      for (const kind of ['grants', 'connections', 'members', 'hosts', 'apps', 'webhooks'] as const)
        console.log('  ' + kind + ': ' + (carried[kind].join(' ') || 'none'))
      console.log('  sign-in codes and refresh tokens: ' + (carried.codes.length + carried.refresh.length))
      console.log('Connections whose credential was replaced since, now using the old one: ' + (carried.rotated.join(' ') || 'none'))
    },
    finish: () => {
      fs.rmSync(journalFile, { force: true })
      syncDir(state)
    },
  }
  if (command === 'begin') {
    ensure(!journal, 'A return is already in progress: use resume, open or abandon')
    ensure(/^\d+\.\d+\.\d+$/.test(older ?? '') && older !== newer, 'Give two different versions: NEWER OLDER')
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
    if (!fs.readFileSync(join(data, 'master.key')).equals(fs.readFileSync(join(previous.store, 'master.key'))))
      console.log(
        'The master key changed since the upgrade. The older release needs the wrapping key that matches the copy: if it does not become healthy, configure that key and run resume.',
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
      hold: reverseDependents(units, show),
      restart: updater.dependentsOf(units, show),
      units: { older: previous.units, newer: current },
      step: 'begin',
    }
    // The journal comes first: with it present, every later interruption is picked up by resume or abandon.
    ops.save(started)
    await advance(started, ops)
  } else {
    ensure(journal, 'No return is in progress')
    if (command === 'open') {
      open(journal, ops)
      return console.log('Open. Running ' + journal.older + '.')
    }
    if (command === 'abandon') {
      const copy = join(journal.store, 'master.key'),
        newer = join(journal.aside, 'master.key')
      if (fs.existsSync(newer) && !fs.readFileSync(copy).equals(fs.readFileSync(newer)))
        console.log('The master key changed since the upgrade: put back the wrapping key configuration of the newer release.')
      await abandon(journal, ops)
      return console.log('Running ' + journal.newer + ' with the state from before the return.')
    }
    await advance(journal, ops)
  }
  const now = read()!
  console.log('Running ' + now.older + '. Held until `open`: ' + (now.hold.join(' ') || 'no dependent unit'))
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => {
    console.error(e.message)
    process.exitCode = 1
  })

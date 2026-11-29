// Return an installation to the release it ran before the last activation, TOGETHER with the vault copy taken then.
// Everything written since is discarded, revocations included. The current state is copied aside first.
// Run on the broker host as root, under the updater's lock, with the newer release's bundled Node:
//   flock -n /opt/openpassword/upgrade-state/lock \
//     /opt/openpassword/releases/NEWER/node/bin/node return-to-previous.mjs NEWER OLDER
import { readFileSync, existsSync, writeFileSync, renameSync, symlinkSync, realpathSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, basename } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'

const root = '/opt/openpassword'
const state = join(root, 'upgrade-state')
const units = ['openpassword-broker.service', 'openpassword-web.service']
const stop = (why) => {
  console.error('STOP: ' + why)
  process.exit(1)
}
const systemctl = (...args) => execFileSync('systemctl', args, { encoding: 'utf8' }).trim()

const [newer, older] = process.argv.slice(2)
if (!/^\d+\.\d+\.\d+$/.test(newer ?? '') || !/^\d+\.\d+\.\d+$/.test(older ?? '')) stop('give NEWER and OLDER versions')
if (process.getuid() !== 0) stop('run as root')
const { restoreStore, snapshotStore, resolveDataDir, dependentsOf } = await import(
  join(root, 'releases', newer, 'deploy/upgrade.ts')
)
if (existsSync(join(state, 'pending.json'))) stop('an activation is unfinished: run upgrade.sh --recover first')
if (basename(realpathSync(join(root, 'current'))) !== newer) stop('the active release is not ' + newer)
const previous = JSON.parse(readFileSync(join(state, 'previous.json'), 'utf8'))
if (previous.version !== older) stop('the recorded previous release is ' + previous.version + ', not ' + older)
if (!previous.store || !existsSync(previous.store)) stop('no vault copy from before the activation is recorded')
if (!existsSync(join(root, 'releases', older, 'node/bin/node'))) stop('release ' + older + ' is not installed')
if (!Array.isArray(previous.units) || previous.units.some((u) => typeof u !== 'string'))
  stop('the recorded unit files are incomplete')
const data = resolveDataDir()
if (!data) stop('the state directory is missing')

const show = (unit) =>
  systemctl(
    'show',
    ...['ActiveState', 'RequiredBy', 'RequisiteOf', 'BoundBy', 'ConsistsOf', 'PropagatesStopTo'].flatMap((p) => ['-p', p]),
    '--',
    unit,
  )
const dependents = dependentsOf(units, show)
systemctl('stop', units[1])
systemctl('stop', units[0])

const aside = join(state, 'return-' + new Date().toISOString().replace(/[:.]/g, '-'))
snapshotStore(data, aside)
console.log('Current state copied aside: ' + aside)

// Grants that are revoked now and come back with the old copy: they must be revoked again.
const grants = (dir) => {
  const db = new DatabaseSync(join(dir, 'vault.sqlite'), { readOnly: true })
  try {
    return new Map(db.prepare('SELECT id,label,active FROM grants').all().map((g) => [g.id, g]))
  } finally {
    db.close()
  }
}
const scratch = join(state, 'return-scratch')
const readCopy = (from) => {
  // Opening a copy must not touch the evidence.
  rmSync(scratch, { recursive: true, force: true })
  execFileSync('cp', ['-a', from, scratch])
  try {
    return grants(scratch)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
const was = readCopy(previous.store),
  is = readCopy(aside)
const revived = [...was.values()].filter((g) => g.active && !is.get(g.id)?.active)

restoreStore(data, previous.store)
const link = join(root, 'current'),
  next = link + '.return'
rmSync(next, { force: true })
symlinkSync(join(root, 'releases', older), next)
renameSync(next, link)
units.forEach((unit, i) => writeFileSync(join('/etc/systemd/system', unit), previous.units[i], { mode: 0o644 }))
systemctl('daemon-reload')
systemctl('start', ...units)
const end = Date.now() + 40000
let healthy = false
while (!healthy && Date.now() < end) {
  try {
    const r = await fetch('http://127.0.0.1:3000/api/health', { signal: AbortSignal.timeout(2500) })
    healthy = r.ok && (await r.json()).status === 'ok'
  } catch {}
  if (!healthy) await sleep(300)
}
if (!healthy) stop(older + ' did not become healthy. The state from before this command is in ' + aside)
if (dependents.length) systemctl('start', '--', ...dependents)
console.log('Running ' + older + ' with the vault copy from before the activation.')
console.log('Grants to revoke again: ' + revived.length)
for (const g of revived) console.log('  ' + g.id + '  ' + g.label)
console.log('Also review anything else changed since the upgrade: members, rotations, connections, passkeys.')

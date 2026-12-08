// The keeper's entry, run as root from an OpenPassword release tree, as the broker is:
//   node --import tsx keeper/main.ts run              the service: poll, act, end, report, every 15 seconds
//   node --import tsx keeper/main.ts remove LEASE     what a Linux timer runs at a lease's end
//   node --import tsx keeper/main.ts timer LEASE UNTIL  what a macOS timer job runs: wait for the deadline, then remove
//   node --import tsx keeper/main.ts check            whether this host is ready to take leases, without changing it
// Everything lives under the host's ZEO_ROOT (/Users/Shared/zeo on Macs, /srv/zeo on Linux): settings in
// config/openpassword-keeper/keeper.json (or OPENPASSWORD_KEEPER_CONFIG), which only root may write, records in
// state/openpassword-keeper. Only sshd's own files sit outside it: the CA key in /etc/ssh, principal files in /var/run.
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import type { HostDriver } from './driver.ts'
import { remove } from './keeper.ts'
import { linuxDriver } from './linux.ts'
import { macDriver } from './macos.ts'
import { keeperLoop } from './run.ts'
import { pinnedKey } from './snapshot.ts'

const config = z
  .object({
    origin: z.string().url(),
    // The directory `openpassword host connect` wrote the keeper's host identity to (OPENPASSWORD_HOST_HOME).
    host_home: z.string().startsWith('/'),
    // The target's list key, as shown to the owner for the target (snapshot_key).
    list_key: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    // The OpenPassword user CA public key file sshd trusts for lease users.
    ca: z.string().startsWith('/'),
    state: z.string().startsWith('/').optional(),
    principals: z.string().startsWith('/'),
    homes: z.string().startsWith('/'),
    // Linux: the lease volume with user quotas, and the other writable places on it.
    volume: z.string().startsWith('/').optional(),
    writable: z.array(z.string().startsWith('/')).default([]),
    // macOS: the places searched for what a lease left, and the Remote Login group.
    searched: z.array(z.string().startsWith('/')).optional(),
    ssh_group: z.string().optional(),
    every: z.number().int().min(5).max(30).default(15),
  })
  .strict()
type Config = z.infer<typeof config>
function root() {
  const r = process.env.ZEO_ROOT
  if (!r || !r.startsWith('/')) throw Error('Set ZEO_ROOT')
  return r
}

const settingsPath = () =>
  resolve(process.env.OPENPASSWORD_KEEPER_CONFIG || join(root(), 'config/openpassword-keeper/keeper.json'))
function load(): Config {
  const path = settingsPath()
  const s = statSync(path)
  if (s.uid !== 0 || (s.mode & 0o022) !== 0) throw Error('The keeper settings must be owned by root and writable by root alone')
  return config.parse(JSON.parse(readFileSync(path, 'utf8')))
}
function identity(c: Config) {
  const origin = new URL(c.origin).origin
  const file = join(c.host_home, createHash('sha256').update(origin).digest('hex') + '.json')
  if ((statSync(file).mode & 0o077) !== 0) throw Error('The host identity file must be private')
  const found = JSON.parse(readFileSync(file, 'utf8')) as { id: string; origin: string; key: string }
  if (found.origin !== origin || !found.id || !found.key) throw Error('The host is not enrolled with ' + origin)
  return found
}
function driver(c: Config): HostDriver {
  // The keeper runs itself again for timers: the same node, the same loader, this same file.
  const self = [process.execPath, ...process.execArgv, resolve(process.argv[1])]
  const state = c.state ?? join(root(), 'state/openpassword-keeper')
  // A timer runs where this process runs and finds the same settings.
  const env = { ZEO_ROOT: root(), OPENPASSWORD_KEEPER_CONFIG: settingsPath() }
  const common = { state, principals: c.principals, homes: c.homes, remover: [...self, 'remove'], ca: c.ca, cwd: process.cwd(), env }
  if (process.platform === 'darwin')
    return macDriver({
      ...common,
      waiter: [...self, 'timer'],
      searched: c.searched ?? [c.homes, join(root(), 'tmp'), '/private/tmp', '/private/var/tmp', '/private/var/folders', '/Users/Shared'],
      skipped: [root()],
      sshGroup: c.ssh_group,
    })
  if (process.platform === 'linux') {
    if (!c.volume) throw Error('Set the lease volume')
    return linuxDriver({ ...common, volume: c.volume, writable: c.writable })
  }
  throw Error('This platform has no keeper driver')
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  if (process.getuid?.() !== 0) throw Error('The keeper runs as root')
  const c = load(),
    host = driver(c)
  if (command === 'run' && args.length === 0) {
    const me = identity(c)
    pinnedKey(c.list_key)
    const stop = new AbortController()
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop.abort())
    console.error('keeper: host ' + me.id + ' polling ' + c.origin)
    await keeperLoop(host, { origin: c.origin, hostId: me.id, hostKey: me.key, listKey: c.list_key, every: c.every }).forever(
      stop.signal,
    )
    return
  }
  const lease = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  if (command === 'remove' && args.length === 1 && lease.test(args[0])) {
    const done = await remove(host, args[0])
    if (done === 'busy') throw Error('The lease is being worked on; the keeper will finish it')
    console.error('keeper: lease ' + args[0] + ' ' + (done?.step ?? 'not recorded'))
    return
  }
  if (command === 'timer' && args.length === 2 && lease.test(args[0]) && /^\d{1,16}$/.test(args[1])) {
    const until = Number(args[1])
    // Wait on the continuous clock in short steps, so that time the host spent asleep counts.
    for (let left = until - host.monotonic(); left > 0; left = until - host.monotonic())
      await host.sleep(Math.min(left, 30000))
    for (;;) {
      const done = await remove(host, args[0])
      if (done !== 'busy') break
    }
    return
  }
  if (command === 'check' && args.length === 0) {
    const me = identity(c)
    const checks: [string, boolean][] = [
      ['host enrolled', !!me.id],
      ['list key pinned', !!pinnedKey(c.list_key)],
      ['sshd admits lease users by certificate alone', await host.isolationProbe()],
      ['writable places bounded', await host.storageBoundaryReady()],
      ['root volume has 4 GiB free', (await host.rootFreeBytes()) >= 4 * 1024 ** 3],
      ['boot identified', !!(await host.bootId())],
      ['monotonic clock readable', host.monotonic() > 0],
    ]
    for (const [name, ok] of checks) console.log((ok ? 'ok   ' : 'FAIL ') + name)
    if (checks.some(([, ok]) => !ok)) process.exitCode = 1
    return
  }
  throw Error('Usage: keeper/main.ts run | remove LEASE | timer LEASE UNTIL | check')
}
main().catch((error) => {
  console.error('keeper: ' + (error as Error).message)
  process.exitCode = 1
})

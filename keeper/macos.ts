// The keeper's driver for macOS hosts: Directory Services for accounts, launchd for timers. It is run as root by
// the keeper's launchd daemon. macOS has no per-user quota and no per-user service manager that outlives a session; the
// driver says so (`quotas`, `userManager`) and the keeper skips those steps.
import { execFileSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { HostDriver, Remaining } from './driver.ts'
import { limits } from './keeper.ts'
import { freeBytes, leaseLock, must, principalFiles, recordFiles, run, sizeBytes, sshdIsolated, type PosixSettings, type Runner } from './posix.ts'

export type MacSettings = PosixSettings & {
  ca: string
  // The waiting command a timer job runs, as argv; the lease and its deadline are appended. It waits on the same
  // monotonic clock as the keeper, then removes the lease (`openpassword host keeper timer LEASE UNTIL`).
  waiter: string[]
  // Every place a lease user can write, searched for what a lease left: the homes and each world-writable directory on
  // the host (the host packet lists them). Default: the homes and the system's temporary and shared directories.
  searched?: string[]
  // Trees inside a searched place that are not searched through it (ZEO_ROOT inside /Users/Shared: its tmp/ is listed on
  // its own, and the rest is not writable by lease users).
  skipped?: string[]
  // The group sshd admits when Remote Login is limited to listed users; lease users are added to it if it exists.
  sshGroup?: string
  sshd?: string
}

// A timer job is named ac.zeo.openpassword.lease.<lease>.<until>. Before the org-wide names it was
// org.openpassword.lease.<lease>.<until>; a timer armed under that name is still stopped and listed for one release.
const label = (lease: string, until: number) => 'ac.zeo.openpassword.lease.' + lease + '.' + until
const legacyLabel = (lease: string, until: number) => 'org.openpassword.lease.' + lease + '.' + until
const labelPattern = /^(?:ac\.zeo|org)\.openpassword\.lease\.([0-9a-f-]{36})\.(\d+)\.plist$/
const inRange = (id: number) => id >= limits.firstId && id <= limits.lastId
const xml = (a: string) => a.replace(/&/g, '&amp;').replace(/</g, '&lt;')
const plist = (name: string, args: string[], cwd: string, env: Record<string, string>) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${name}</string>
<key>ProgramArguments</key><array>${args.map((a) => '<string>' + xml(a) + '</string>').join('')}</array>
<key>WorkingDirectory</key><string>${xml(cwd)}</string>
<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => '<key>' + xml(k) + '</key><string>' + xml(v) + '</string>').join('')}<key>OPENPASSWORD_TIMER_LABEL</key><string>${name}</string></dict>
<key>Umask</key><integer>63</integer>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>10</integer>
</dict></plist>
`

// CLOCK_MONOTONIC on macOS is the continuous clock: it keeps counting while the host sleeps. Node does not expose it, so it
// is read through the system perl, which does.
export function continuousClock() {
  const out = execFileSync('/usr/bin/perl', ['-MTime::HiRes=clock_gettime,CLOCK_MONOTONIC', '-e', 'printf "%.0f", clock_gettime(CLOCK_MONOTONIC)*1000'])
  const ms = Number(String(out))
  if (!Number.isSafeInteger(ms) || ms <= 0) throw Error('The continuous clock could not be read')
  return ms
}

export function macDriver(settings: MacSettings, runner: Runner = run, clock: () => number = continuousClock): HostDriver {
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
  const principals = principalFiles(settings.principals)
  const timers = join(settings.state, 'timers')
  const searched = settings.searched ?? [settings.homes, '/private/tmp', '/private/var/tmp', '/private/var/folders', '/Users/Shared']
  const ok = async (file: string, args: string[]) => (await runner(file, args)).code === 0
  const dscl = (args: string[]) => must(runner, '/usr/bin/dscl', ['.', ...args])
  const search = async (kind: 'Users' | 'Groups', key: string, value: string) =>
    (await runner('/usr/bin/dscl', ['.', '-search', '/' + kind, key, value])).out.trim().length > 0
  // Every account or group with its id, from Directory Services.
  const ids = async (kind: 'Users' | 'Groups') =>
    (await runner('/usr/bin/dscl', ['.', '-list', '/' + kind, kind === 'Users' ? 'UniqueID' : 'PrimaryGroupID'])).out
      .split('\n')
      .map((l) => l.trim().split(/\s+/))
      .filter((f) => f.length === 2)
      .map(([name, id]) => ({ name, id: Number(id) }))
  const processes = async () =>
    (await runner('/bin/ps', ['-axo', 'uid=,ruid=,svuid=']))
      .out.split('\n')
      .map((l) => l.trim().split(/\s+/).map(Number))
      .filter((r) => r.length === 3 && r.every(Number.isFinite))
  // find arguments for one place: the skipped trees inside it are pruned.
  const within = (place: string, test: string[], action: string[]) => {
    const prune = (settings.skipped ?? []).filter((s) => s.startsWith(place + '/'))
    return ['-x', place, ...prune.flatMap((s) => ['-path', s, '-prune', '-o']), ...test, ...action]
  }
  // Files owned by the given identities in the places a user can write to, by owner.
  async function owners(test: string[]) {
    const out: number[] = []
    for (const place of searched) {
      const r = await runner('/usr/bin/find', within(place, test, ['-print0']))
      for (const path of r.out.split('\0').filter(Boolean))
        try {
          out.push(statSync(path).uid)
        } catch {}
    }
    return out
  }
  const ownedBy = (uid: number) => ['(', '-user', String(uid), '-o', '-group', String(uid), ')']
  async function loaded(name: string) {
    return ok('/bin/launchctl', ['print', 'system/' + name])
  }
  async function bootId() {
    const id = (await must(runner, '/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'])).trim()
    if (!/^[0-9A-Fa-f-]{36}$/.test(id)) throw Error('The boot session could not be read')
    return id
  }
  // Timer files are kept per boot. launchd forgets every job at a boot but the files stay, so only the running boot's
  // folder names jobs that can be loaded; the folders of earlier boots are deleted when timers are listed.
  const bootTimers = async () => join(timers, await bootId())
  return {
    quotas: false,
    userManager: false,
    files: recordFiles(join(settings.state, 'records')),
    now: () => Date.now(),
    monotonic: clock,
    bootId,
    sleep,
    lock: leaseLock(settings.state, sleep),

    accountExists: async (user) => ok('/usr/bin/dscl', ['.', '-read', '/Users/' + user, 'UniqueID']),
    idInUse: async (id) =>
      (await search('Users', 'UniqueID', String(id))) ||
      (await search('Groups', 'PrimaryGroupID', String(id))) ||
      (await processes()).some((p) => p.includes(id)) ||
      (await owners(ownedBy(id))).length > 0,
    maskUserManager: async () => true,
    unmaskUserManager: async () => {},
    createAccount: async (user, uid) => {
      const home = join(settings.homes, user)
      if (!(await ok('/usr/bin/dscl', ['.', '-read', '/Groups/' + user]))) {
        await dscl(['-create', '/Groups/' + user])
        await dscl(['-create', '/Groups/' + user, 'PrimaryGroupID', String(uid)])
        await dscl(['-create', '/Groups/' + user, 'RealName', 'OpenPassword lease'])
      }
      if (!(await ok('/usr/bin/dscl', ['.', '-read', '/Users/' + user]))) await dscl(['-create', '/Users/' + user])
      for (const [key, value] of [
        ['UniqueID', String(uid)],
        ['PrimaryGroupID', String(uid)],
        ['UserShell', '/bin/zsh'],
        ['NFSHomeDirectory', home],
        ['RealName', 'OpenPassword lease'],
        ['IsHidden', '1'],
        // No password: '*' admits no password login; the certificate is the only way in.
        ['Password', '*'],
      ])
        await dscl(['-create', '/Users/' + user, key, value])
      await must(runner, '/usr/bin/install', ['-d', '-m', '0700', '-o', String(uid), '-g', String(uid), home])
      if (settings.sshGroup && (await ok('/usr/bin/dscl', ['.', '-read', '/Groups/' + settings.sshGroup])))
        await must(runner, '/usr/sbin/dseditgroup', ['-o', 'edit', '-a', user, '-t', 'user', settings.sshGroup])
    },
    setQuota: async () => false,

    writePrincipal: (user) => principals.write(user),
    removePrincipal: (user) => principals.remove(user),

    // A launchd job loaded from a file in this boot's timer folder; launchd does not keep it across a boot, and the file
    // is then ignored and deleted. The job waits on the continuous clock and then removes the lease; it is started again
    // only if it fails.
    armTimer: async (lease, until) => {
      const folder = await bootTimers(),
        name = label(lease, until),
        file = join(folder, name + '.plist')
      await mkdir(folder, { recursive: true, mode: 0o700 })
      await writeFile(file, plist(name, [...settings.waiter, lease, String(until)], settings.cwd, settings.env), { mode: 0o600 })
      if (!(await loaded(name))) await must(runner, '/bin/launchctl', ['bootstrap', 'system', file])
    },
    stopTimer: async (lease, until) => {
      for (const name of [label(lease, until), legacyLabel(lease, until)]) {
        // The job that is running this removal is not stopped from inside itself; it ends when the removal is done.
        if (process.env.OPENPASSWORD_TIMER_LABEL !== name && (await loaded(name)))
          await must(runner, '/bin/launchctl', ['bootout', 'system/' + name])
        await rm(join(await bootTimers(), name + '.plist'), { force: true })
      }
    },
    armedTimers: async () => {
      const boot = await bootId()
      let names: string[] = []
      // Deleting an earlier boot's folder and reading this boot's are separate: a failed delete must not hide the timers
      // armed for this boot.
      try {
        for (const entry of readdirSync(timers)) if (entry !== boot) await rm(join(timers, entry), { recursive: true, force: true })
      } catch {}
      try {
        names = readdirSync(join(timers, boot))
      } catch {}
      return names
        .map((n) => labelPattern.exec(n))
        .filter((m): m is RegExpExecArray => !!m)
        .map((m) => ({ lease: m[1], until: Number(m[2]) }))
        // A timer armed under both names is one timer.
        .filter((t, i, all) => all.findIndex((o) => o.lease === t.lease && o.until === t.until) === i)
    },

    lockAccount: async (user) => {
      if (await ok('/usr/bin/dscl', ['.', '-read', '/Users/' + user]))
        await dscl(['-create', '/Users/' + user, 'AuthenticationAuthority', ';DisabledUser;'])
    },
    killSessions: async (uid) => {
      await runner('/bin/launchctl', ['bootout', 'user/' + uid])
      await runner('/usr/bin/pkill', ['-KILL', '-U', String(uid)])
      await runner('/usr/bin/pkill', ['-KILL', '-u', String(uid)])
    },
    processCount: async (uid) => (await processes()).filter((p) => p.includes(uid)).length,
    removeScheduledAndIpc: async (user, uid) => {
      await runner('/usr/bin/crontab', ['-r', '-u', user])
      const at = await runner('/usr/bin/atq', [])
      for (const l of at.out.split('\n')) {
        const f = l.trim().split(/\s+/)
        if (f.length > 1 && f.includes(user)) await runner('/usr/bin/atrm', [f[0]])
      }
      // System V objects: `ipcs -b -c -o` is not numeric on macOS, so ids are matched by the user's name.
      for (const [kind, flag] of [['-m', '-m'], ['-s', '-s'], ['-q', '-q']])
        for (const l of (await runner('/usr/bin/ipcs', [kind, '-c'])).out.split('\n')) {
          const f = l.trim().split(/\s+/)
          if (f.length > 6 && /^\d+$/.test(f[1]) && f.includes(user)) await runner('/usr/bin/ipcrm', [flag, f[1]])
        }
    },
    deleteOwnedFiles: async (user, uid) => {
      await rm(join(settings.homes, user), { recursive: true, force: true })
      for (const place of searched) await runner('/usr/bin/find', within(place, ['-depth', ...ownedBy(uid)], ['-delete']))
    },
    removeAccount: async (user) => {
      if (settings.sshGroup) await runner('/usr/sbin/dseditgroup', ['-o', 'edit', '-d', user, '-t', 'user', settings.sshGroup])
      if (await ok('/usr/bin/dscl', ['.', '-read', '/Users/' + user])) await dscl(['-delete', '/Users/' + user])
      if (await ok('/usr/bin/dscl', ['.', '-read', '/Groups/' + user])) await dscl(['-delete', '/Groups/' + user])
    },
    remaining: async (user, uid): Promise<Remaining> => ({
      accounts:
        (await ok('/usr/bin/dscl', ['.', '-read', '/Users/' + user])) || (await search('Users', 'UniqueID', String(uid))) ? 1 : 0,
      processes: (await processes()).filter((p) => p.includes(uid)).length,
      files: (await owners(ownedBy(uid))).length + (principals.has(user) ? 1 : 0),
      groups:
        (await ok('/usr/bin/dscl', ['.', '-read', '/Groups/' + user])) || (await search('Groups', 'PrimaryGroupID', String(uid)))
          ? 1
          : 0,
      ids: 0,
    }),
    unrecorded: async (held): Promise<Remaining> => {
      const outside = (id: number) => inRange(id) && !held.includes(id)
      // find(1) on macOS matches one owner at a time. Files of an identity in the range with no account are found as
      // owned by nobody; an account in the range that still exists is counted under `accounts` already.
      const range: number[] = []
      for (const place of searched) {
        const r = await runner('/usr/bin/find', within(place, ['(', '-nouser', '-o', '-nogroup', ')'], ['-print0']))
        for (const path of r.out.split('\0').filter(Boolean))
          try {
            const s = statSync(path)
            if (outside(s.uid) || outside(s.gid)) range.push(s.uid)
          } catch {}
      }
      return {
        accounts: (await ids('Users')).filter((u) => outside(u.id)).length,
        processes: (await processes()).filter((p) => p.some(outside)).length,
        files: range.length,
        groups: (await ids('Groups')).filter((g) => outside(g.id)).length,
        ids: 0,
      }
    },

    // With no quota there is no lease volume; the root volume's free space floor is what admission rests on.
    storageBoundaryReady: async () => {
      try {
        const s = statSync(settings.homes)
        return s.isDirectory() && s.uid === 0 && (s.mode & 0o022) === 0
      } catch {
        return false
      }
    },
    leaseVolumeBytes: () => sizeBytes(settings.homes),
    rootFreeBytes: () => freeBytes('/System/Volumes/Data'),
    isolationProbe: () => sshdIsolated(runner, settings.sshd ?? '/usr/sbin/sshd', { ca: settings.ca, principals: settings.principals }),

    ready: async () => {},
    progress: async () => {},
  }
}

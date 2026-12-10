// The keeper's driver for Linux hosts: systemd for timers and the user manager, shadow-utils for
// accounts, user quotas on the lease volume. It is run as root by the keeper's systemd service.
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { HostDriver, Remaining } from './driver.ts'
import { limits } from './keeper.ts'
import { freeBytes, leaseLock, must, principalFiles, recordFiles, run, sizeBytes, sshdIsolated, type PosixSettings, type Runner } from './posix.ts'

export type LinuxSettings = PosixSettings & {
  // The CA file sshd trusts for lease users, and the volume lease homes live on (with user quotas on).
  ca: string
  volume: string
  // Places other than homes where a user can write; each must be on the lease volume, so the quota bounds them too.
  writable: string[]
  sshd?: string
}

const unit = (lease: string, until: number) => 'openpassword-lease-' + lease + '-' + until
const unitPattern = /^openpassword-lease-([0-9a-f-]{36})-(\d+)\.timer$/
const inRange = (id: number) => id >= limits.firstId && id <= limits.lastId

export function linuxDriver(
  settings: LinuxSettings,
  runner: Runner = run,
  uptime: () => number = () => Math.floor(Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]) * 1000),
): HostDriver {
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
  const principals = principalFiles(settings.principals)
  const ok = async (file: string, args: string[]) => (await runner(file, args)).code === 0
  // Every place a lease user can write: the homes and the other writable places, all on the lease volume.
  const searched = () => [settings.homes, ...settings.writable]
  // Files owned by any of the given identities in the places a user can write, by owner.
  async function owners(test: string[]) {
    const out: number[] = []
    for (const place of searched()) {
      const r = await runner('find', [place, '-xdev', ...test, '-printf', '%U\n'])
      for (const line of r.out.split('\n')) if (line) out.push(Number(line))
    }
    return out
  }
  const processes = async () =>
    (await runner('ps', ['-eo', 'uid=,ruid=,suid=']))
      .out.split('\n')
      .map((l) => l.trim().split(/\s+/).map(Number))
      .filter((r) => r.length === 3 && r.every(Number.isFinite))
  const entries = async (db: string) =>
    (await runner('getent', [db])).out
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split(':'))
  const subordinate = () => {
    const ranges: { name: string; from: number; to: number }[] = []
    for (const file of ['/etc/subuid', '/etc/subgid'])
      try {
        for (const l of readFileSync(file, 'utf8').split('\n')) {
          const [name, from, count] = l.split(':')
          if (name && from && count) ranges.push({ name, from: Number(from), to: Number(from) + Number(count) - 1 })
        }
      } catch {}
    return ranges
  }
  // /proc/sysvipc/{shm,sem,msg}: a header naming the columns, then one numeric row per object.
  function sysv(uid: number) {
    const found: { flag: string; id: string }[] = []
    for (const [table, flag, key] of [['shm', '-m', 'shmid'], ['sem', '-s', 'semid'], ['msg', '-q', 'msqid']]) {
      let text = ''
      try {
        text = readFileSync('/proc/sysvipc/' + table, 'utf8')
      } catch {
        continue
      }
      const [head, ...rows] = text.split('\n').map((l) => l.trim().split(/\s+/))
      const at = (name: string) => head.indexOf(name)
      for (const row of rows)
        if (row.length === head.length && [row[at('uid')], row[at('cuid')]].includes(String(uid)))
          found.push({ flag, id: row[at(key)] })
    }
    return found
  }
  return {
    files: recordFiles(join(settings.state, 'records')),
    now: () => Date.now(),
    // CLOCK_BOOTTIME, which keeps counting while the host is suspended; systemd's boot timers count on the same clock.
    monotonic: uptime,
    bootId: async () => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    sleep,
    lock: leaseLock(settings.state, sleep),

    accountExists: async (user) => ok('getent', ['passwd', user]),
    idInUse: async (id) =>
      (await ok('getent', ['passwd', String(id)])) ||
      (await ok('getent', ['group', String(id)])) ||
      subordinate().some((r) => r.from <= id && id <= r.to) ||
      (await processes()).some((p) => p.includes(id)) ||
      (await owners(['(', '-uid', String(id), '-o', '-gid', String(id), ')'])).length > 0,
    maskUserManager: async (uid) => {
      await must(runner, 'systemctl', ['mask', '--runtime', 'user@' + uid + '.service'])
      return (await runner('systemctl', ['is-enabled', 'user@' + uid + '.service'])).out.trim() === 'masked-runtime'
    },
    unmaskUserManager: async (uid) => void (await must(runner, 'systemctl', ['unmask', '--runtime', 'user@' + uid + '.service'])),
    createAccount: async (user, uid) => {
      if (!(await ok('getent', ['group', user]))) await must(runner, 'groupadd', ['-g', String(uid), user])
      if (!(await ok('getent', ['passwd', user])))
        await must(runner, 'useradd', ['-u', String(uid), '-g', String(uid), '-M', '-d', join(settings.homes, user),
          '-s', '/bin/bash', '-c', 'OpenPassword lease', '-p', '*', '-K', 'UMASK=077', user])
      await must(runner, 'install', ['-d', '-m', '0700', '-o', String(uid), '-g', String(uid), join(settings.homes, user)])
    },
    setQuota: async (uid, bytes, inodes) => {
      const blocks = String(Math.floor(bytes / 1024))
      await must(runner, 'setquota', ['-u', String(uid), blocks, blocks, String(inodes), String(inodes), settings.volume])
      const r = await runner('quota', ['-w', '-u', '-p', '--show-mntpoint', '-l', String(uid)])
      const line = r.out.split('\n').find((l) => l.trim().split(/\s+/)[0] === settings.volume)
      if (!line) return false
      const f = line.trim().split(/\s+/)
      // mount, blocks, quota, limit, grace, files, quota, limit, grace
      return f[3] === blocks && f[7] === String(inodes)
    },

    writePrincipal: (user) => principals.write(user),
    removePrincipal: (user) => principals.remove(user),

    // A transient timer that fires after the time left on the boot clock (at once if already past) and does not survive a
    // boot. The service it starts runs the remover for the lease. It is armed relative to now (--on-active), not to boot
    // (--on-boot): systemd shifts a boot-relative time by the suspend that came before the timer was computed, so it
    // would fire that much late, while a time relative to now is exact. WakeSystem makes systemd wait on
    // CLOCK_BOOTTIME_ALARM, which counts through suspend like the keeper's clock (/proc/uptime); without it the timer waits
    // on CLOCK_MONOTONIC, which stops in suspend. It also wakes a sleeping host to end the lease.
    armTimer: async (lease, until) => {
      const name = unit(lease, until)
      if ((await runner('systemctl', ['is-active', name + '.timer'])).out.trim() === 'active') return
      await must(runner, 'systemd-run', ['--unit=' + name, '--on-active=' + Math.max(1, Math.ceil((until - uptime()) / 1000)) + 's',
        '--timer-property=AccuracySec=1s', '--timer-property=WakeSystem=yes', '--property=Type=oneshot', '--property=UMask=0077',
        '--working-directory=' + settings.cwd,
        ...Object.entries(settings.env).map(([k, v]) => '--setenv=' + k + '=' + v),
        '--', ...settings.remover, lease])
    },
    stopTimer: async (lease, until) => {
      await runner('systemctl', ['stop', unit(lease, until) + '.timer'])
      await runner('systemctl', ['reset-failed', unit(lease, until) + '.timer'])
    },
    armedTimers: async () =>
      (await runner('systemctl', ['list-units', '--all', '--plain', '--no-legend', '--type=timer', 'openpassword-lease-*']))
        .out.split('\n')
        .map((l) => unitPattern.exec(l.trim().split(/\s+/)[0] ?? ''))
        .filter((m): m is RegExpExecArray => !!m)
        .map((m) => ({ lease: m[1], until: Number(m[2]) * 1 })),

    lockAccount: async (user) => {
      if (await ok('getent', ['passwd', user])) await must(runner, 'usermod', ['-L', '-e', '1', user])
    },
    killSessions: async (uid) => {
      await runner('loginctl', ['kill-user', '--signal=KILL', String(uid)])
      for (const flag of ['-u', '-U']) await runner('pkill', ['-KILL', flag, String(uid)])
    },
    processCount: async (uid) => (await processes()).filter((p) => p.includes(uid)).length,
    removeScheduledAndIpc: async (user, uid) => {
      await runner('crontab', ['-r', '-u', user])
      const at = await runner('atq', [])
      for (const l of at.out.split('\n')) {
        const f = l.trim().split(/\s+/)
        if (f.length > 1 && f[f.length - 1] === user) await runner('atrm', [f[0]])
      }
      // System V objects the user owns or made, from the kernel's numeric tables, removed by id.
      for (const id of sysv(uid)) await runner('ipcrm', [id.flag, id.id])
      await runner('loginctl', ['terminate-user', String(uid)])
    },
    deleteOwnedFiles: async (_user, uid) => {
      for (const place of searched())
        await runner('find', [place, '-xdev', '-depth', '(', '-uid', String(uid), '-o', '-gid', String(uid), ')', '-delete'])
    },
    removeAccount: async (user, uid) => {
      if (await ok('getent', ['passwd', user])) await must(runner, 'userdel', [user])
      if (await ok('getent', ['group', user])) await must(runner, 'groupdel', [user])
      await runner('setquota', ['-u', String(uid), '0', '0', '0', '0', settings.volume])
    },
    remaining: async (user, uid): Promise<Remaining> => ({
      accounts: (await ok('getent', ['passwd', user])) || (await ok('getent', ['passwd', String(uid)])) ? 1 : 0,
      processes: (await processes()).filter((p) => p.includes(uid)).length,
      files: (await owners(['(', '-uid', String(uid), '-o', '-gid', String(uid), ')'])).length + (principals.has(user) ? 1 : 0),
      groups: (await ok('getent', ['group', user])) || (await ok('getent', ['group', String(uid)])) ? 1 : 0,
      ids: subordinate().filter((r) => r.name === user || r.name === String(uid)).length + sysv(uid).length,
    }),
    unrecorded: async (held): Promise<Remaining> => {
      const outside = (id: number) => inRange(id) && !held.includes(id)
      const range = ['(', '-uid', '+' + (limits.firstId - 1), '-uid', '-' + (limits.lastId + 1), ')']
      return {
        accounts: (await entries('passwd')).filter((f) => outside(Number(f[2]))).length,
        processes: (await processes()).filter((p) => p.some(outside)).length,
        files: (await owners(range)).filter(outside).length,
        groups: (await entries('group')).filter((f) => outside(Number(f[2]))).length,
        ids: subordinate().filter((r) => r.from <= limits.lastId && r.to >= limits.firstId).length,
      }
    },

    // Every place a lease user can write is on the lease volume, whose user quotas are on.
    storageBoundaryReady: async () => {
      try {
        const device = statSync(settings.volume).dev
        if (statSync(settings.homes).dev !== device) return false
        if (!settings.writable.every((p) => statSync(p).dev === device)) return false
      } catch {
        return false
      }
      return (await runner('quotaon', ['-p', '-u', settings.volume])).out.includes('is on')
    },
    leaseVolumeBytes: () => sizeBytes(settings.volume),
    rootFreeBytes: () => freeBytes('/'),
    isolationProbe: () => sshdIsolated(runner, settings.sshd ?? '/usr/sbin/sshd', { ca: settings.ca, principals: settings.principals }),

    ready: async () => {
      if (process.env.NOTIFY_SOCKET) await runner('systemd-notify', ['--ready'])
    },
    progress: async () => {
      if (process.env.WATCHDOG_USEC) await runner('systemd-notify', ['WATCHDOG=1'])
    },
  }
}

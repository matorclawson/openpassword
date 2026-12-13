// What the Linux and macOS drivers share: the record directory, the per-lease lock, the principal files sshd reads, and
// one way to run a host command, which tests replace. Every path here is root's; the keeper runs as root.
import { execFile } from 'node:child_process'
import { closeSync, constants, fsyncSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, statfs, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Held, HostFiles } from './driver.ts'

export type Result = { code: number; out: string; err: string }
// Runs a program with arguments, never through a shell. A program that cannot be started reads as code 127.
export type Runner = (file: string, args: string[], input?: string) => Promise<Result>

export const run: Runner = (file, args, input) =>
  new Promise((resolve) => {
    const child = execFile(file, args, { maxBuffer: 64 * 1024 * 1024, timeout: 300000 }, (error, out, err) => {
      const code = error ? (typeof (error as any).code === 'number' ? (error as any).code : 127) : 0
      resolve({ code, out: String(out), err: String(err) })
    })
    if (input !== undefined) child.stdin?.end(input)
  })

// Fails with the program's own words when it does not succeed.
export async function must(runner: Runner, file: string, args: string[], input?: string) {
  const r = await runner(file, args, input)
  if (r.code !== 0) throw Error(file.split('/').pop() + ' ' + args[0] + ' failed: ' + (r.err || r.out).trim().slice(0, 200))
  return r.out
}

export type PosixSettings = {
  // Records, locks and timer files. Records must survive a restart; the principal directory must not survive a boot.
  state: string
  principals: string
  // Where lease homes are made.
  homes: string
  // The command a timer runs to remove one lease, as argv: the lease id is appended.
  remover: string[]
  // Where that command runs and what it is given: the keeper's own release directory, ZEO_ROOT and settings path. A
  // timer starts with none of the service's (systemd-run's unit at /, a launchd job with an empty environment), and
  // without them `--import tsx` does not resolve and the remover cannot find its settings.
  cwd: string
  env: Record<string, string>
}

// Records: write to a temporary file, fsync, rename, fsync the directory.
export function recordFiles(root: string): HostFiles {
  const path = (name: string) => {
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(name) || name.split('/').some((p) => p === '..' || p === '' || p === '.'))
      throw Error('Unexpected record name')
    return join(root, name)
  }
  return {
    read: async (name) => {
      try {
        return await readFile(path(name), 'utf8')
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw e
      }
    },
    write: async (name, text) => {
      const file = path(name),
        dir = dirname(file)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const temporary = file + '.' + process.pid + '.tmp'
      const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600)
      try {
        writeSync(fd, text)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(temporary, file)
      const d = openSync(dir, constants.O_RDONLY)
      try {
        fsyncSync(d)
      } finally {
        closeSync(d)
      }
    },
    list: async (directory) => {
      try {
        return (await readdir(path(directory))).filter((n) => !n.endsWith('.tmp'))
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw e
      }
    },
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}
// A lease's removal lock: a file made exclusively, holding the owner's pid. One whose owner has died is taken over; the
// take-over renames the dead lock aside first, so two takers cannot both win.
export function leaseLock(root: string, sleep: (ms: number) => Promise<void>) {
  return async (lease: string, waitMs: number): Promise<Held | null> => {
    if (!/^[0-9a-f-]{36}$/.test(lease)) throw Error('Unexpected lease id')
    await mkdir(join(root, 'locks'), { recursive: true, mode: 0o700 })
    const file = join(root, 'locks', lease)
    for (const start = Date.now(); ; ) {
      try {
        const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
        writeSync(fd, String(process.pid))
        closeSync(fd)
        const held: Held = {
          lease,
          held: true,
          release: async () => {
            if (!held.held) return
            held.held = false
            rmSync(file, { force: true })
          },
        }
        return held
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      }
      let owner = 0
      try {
        owner = Number(readFileSync(file, 'utf8'))
      } catch {
        continue
      }
      if (owner > 0 && !alive(owner)) {
        const aside = file + '.' + process.pid + '.dead'
        try {
          renameSync(file, aside)
          // Another taker may have replaced the dead lock in the meantime: put a live one back.
          const moved = Number(readFileSync(aside, 'utf8'))
          if (moved !== owner) renameSync(aside, file)
          else rmSync(aside, { force: true })
        } catch {
          // Someone else took it over first.
        }
        continue
      }
      if (Date.now() - start >= waitMs) return null
      await sleep(250)
    }
  }
}

// The file sshd reads (AuthorizedPrincipalsFile <dir>/%u): the only principal it admits for that user is the user's own
// name, which is what the broker's certificate carries.
export function principalFiles(dir: string) {
  return {
    write: async (user: string) => {
      await mkdir(dir, { recursive: true, mode: 0o755 })
      await writeFile(join(dir, user + '.tmp'), user + '\n', { mode: 0o644 })
      renameSync(join(dir, user + '.tmp'), join(dir, user))
    },
    remove: async (user: string) => rm(join(dir, user), { force: true }),
    has: (user: string) => {
      try {
        return readdirSync(dir).includes(user)
      } catch {
        return false
      }
    },
  }
}

export async function freeBytes(path: string) {
  const s = await statfs(path)
  return s.bavail * s.bsize
}
export async function sizeBytes(path: string) {
  const s = await statfs(path)
  return s.blocks * s.bsize
}

// Settings sshd must have for a lease user, checked from its effective configuration for a sample lease user (`sshd -T
// -C`). This is the isolation probe: a host whose sshd would admit a lease user any other way is not ready.
export async function sshdIsolated(runner: Runner, sshd: string, expect: { ca: string; principals: string }) {
  const r = await runner(sshd, ['-T', '-C', 'user=op-aaaaaaaaaaaa,host=probe.invalid,addr=192.0.2.1,laddr=192.0.2.2,lport=22'])
  if (r.code !== 0) return false
  const lines = new Set(r.out.split('\n').map((l) => l.trim().toLowerCase()))
  const need = [
    'trustedusercakeys ' + expect.ca.toLowerCase(),
    'authorizedprincipalsfile ' + join(expect.principals, '%u').toLowerCase(),
    'authorizedkeysfile none',
    'passwordauthentication no',
    'kbdinteractiveauthentication no',
    'hostbasedauthentication no',
    'allowagentforwarding no',
    'allowtcpforwarding no',
    'allowstreamlocalforwarding no',
    'x11forwarding no',
    'permittunnel no',
    'permituserrc no',
    'permituserenvironment no',
  ]
  return need.every((l) => lines.has(l))
}

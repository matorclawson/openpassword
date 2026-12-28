// `openpassword migrate-paths`: moves a person's own state to the ac.zeo places. Each place is copied, the copy checked
// file by file, the original kept under backups, and a link left where it was, so an older release still finds it.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { holds, notState, places, type Place } from '@openpassword/client/paths'

// The commands of other openpassword processes of this account that keep state open.
export function runningNow(): string[] {
  return execFileSync('ps', ['-x', '-o', 'pid=,command='], { encoding: 'utf8' })
    .split('\n')
    .flatMap((line) => {
      const [, pid, command] = /^\s*(\d+)\s+(.*)$/.exec(line) ?? []
      return pid && Number(pid) !== process.pid ? [command] : []
    })
}
const busy = /openpassword\S*\s+(host\s+(serve|proxy)|mcp|secret\s+keeper)\b/

// Whether a broker holds the vault in this folder.
function brokerOn(dir: string) {
  if (!existsSync(join(dir, 'engine-owner.sqlite'))) return false
  const lock = new DatabaseSync(join(dir, 'engine-owner.sqlite'))
  try {
    lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; ROLLBACK')
    return false
  } catch {
    return true
  } finally {
    lock.close()
  }
}

// Every file under a folder with its digest, to tell that a copy is whole. Sockets and locks are not state.
function contents(place: Place, root: string, under = ''): string[] {
  return readdirSync(join(root, under))
    .filter((entry) => under || !notState(place, entry))
    .sort()
    .flatMap((entry) => {
      const path = join(under, entry),
        is = lstatSync(join(root, path))
      if (is.isDirectory()) return contents(place, root, path)
      return is.isFile() ? [path + ' ' + createHash('sha256').update(readFileSync(join(root, path))).digest('hex')] : []
    })
}

const linked = (path: string) => {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

export function migratePaths(home: string, env: Record<string, string | undefined>, running: string[], platform: string = process.platform) {
  const { state, all } = places(home, platform)
  const named: Partial<Record<Place, string | undefined>> = {
    hosts: env.OPENPASSWORD_HOST_HOME,
    keeper: env.OPENPASSWORD_KEEPER_HOME,
    agents: env.OPENPASSWORD_AGENT_HOME,
    server: env.OPENPASSWORD_HOME,
  }
  // Everything is checked before anything moves.
  const move = (Object.keys(all) as Place[]).filter((place) => {
    const { now, earlier } = all[place]
    if (named[place] || linked(earlier) || !holds(place, earlier)) return false
    if (holds(place, now)) throw Error(`State exists in both ${earlier} and ${now}. Nothing was moved; keep one of them.`)
    return true
  })
  if (!move.length) return ['Nothing to move.']
  const open = running.find((command) => busy.test(command))
  if (open) throw Error('Stop this first, then run migrate-paths again: ' + open + '\nNothing was moved.')
  if (move.includes('server') && brokerOn(all.server.earlier))
    throw Error('The server is running on ' + all.server.earlier + '. Stop it first. Nothing was moved.')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const said: string[] = []
  for (const place of move) {
    const { now, earlier } = all[place],
      backup = join(state, 'backups', place + '-' + stamp)
    mkdirSync(dirname(now), { recursive: true, mode: 0o700 })
    mkdirSync(dirname(backup), { recursive: true, mode: 0o700 })
    cpSync(earlier, now, {
      recursive: true,
      preserveTimestamps: true,
      verbatimSymlinks: true,
      filter: (from) =>
        !(dirname(from) === earlier && notState(place, from.slice(earlier.length + 1))) && !lstatSync(from).isSocket(),
    })
    if (contents(place, earlier).join('\n') !== contents(place, now).join('\n')) {
      rmSync(now, { recursive: true, force: true })
      throw Error('The copy of ' + earlier + ' did not match it. It was left where it is.')
    }
    renameSync(earlier, backup)
    symlinkSync(now, earlier)
    said.push('Moved ' + earlier + ' to ' + now + ' (the original is in ' + backup + ').')
  }
  // The folders that sat inside the CLI's earlier place are reached through its link.
  if (move.includes('cli'))
    for (const place of ['hosts', 'keeper', 'agents'] as const) {
      const inside = join(all.cli.now, place === 'hosts' ? 'hosts' : 'openpassword-' + place)
      if (existsSync(all[place].now) && !linked(inside) && !existsSync(inside)) symlinkSync(all[place].now, inside)
    }
  return said
}

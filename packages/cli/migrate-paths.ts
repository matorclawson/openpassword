// `openpassword migrate-paths`: moves a person's own state to the ac.zeo places. Each place is first copied under
// backups and the copy checked file by file; then the folder itself is renamed to its new place and a link left where
// it was, so an older release still finds it. The files are never duplicated as live state: a process that opened one
// before the rename goes on writing to the same file.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { holds, migrationLock, places, unreachable, type Place } from '@openpassword/client/paths'

// The commands of other openpassword processes of this account that keep state open.
export function runningNow(): string[] {
  return execFileSync('ps', ['-x', '-o', 'pid=,command='], { encoding: 'utf8' })
    .split('\n')
    .flatMap((line) => {
      const [, pid, command] = /^\s*(\d+)\s+(.*)$/.exec(line) ?? []
      return pid && Number(pid) !== process.pid ? [command] : []
    })
}
// The installed command, and the workspace's own entry point.
const busy = /(openpassword\S*|cli\/(dist\/)?index\.[jt]s|(^|\s)(\.\/)?dist\/index\.js)\s+(host\s+(serve|proxy)|mcp|secret\s+keeper)\b/

const at = (path: string) => {
  try {
    return lstatSync(path)
  } catch {
    return undefined
  }
}

// Every entry under a folder, folders before what they hold, leaving out the folders in `skip`.
function walk(root: string, skip: string[] = [], under = ''): string[] {
  return readdirSync(join(root, under))
    .sort()
    .flatMap((entry) => {
      const path = join(under, entry)
      if (skip.includes(path)) return []
      return lstatSync(join(root, path)).isDirectory() ? [path, ...walk(root, skip, path)] : [path]
    })
}

// What a folder holds, to tell that a copy is whole: each file with its digest, each link with its target.
const contents = (root: string) =>
  walk(root).flatMap((path) => {
    const full = join(root, path),
      is = lstatSync(full)
    if (is.isDirectory()) return [path + '/']
    if (is.isSymbolicLink()) return [path + ' -> ' + readlinkSync(full)]
    return is.isFile() ? [path + ' ' + createHash('sha256').update(readFileSync(full)).digest('hex')] : []
  })

// Whether another process holds this database or lock file. A file that is neither is held by nobody.
function held(path: string) {
  let lock: DatabaseSync | undefined
  try {
    lock = new DatabaseSync(path)
    lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; ROLLBACK')
    return false
  } catch (e) {
    const { errcode } = e as { errcode?: number }
    return errcode !== undefined && [5, 6].includes(errcode & 255)
  } finally {
    lock?.close()
  }
}

// What stands against moving a folder: a link that would lead elsewhere from the new place, or a file in use.
function check(root: string, skip: string[]) {
  for (const path of walk(root, skip)) {
    const full = join(root, path),
      is = lstatSync(full)
    if (is.isSymbolicLink()) {
      const target = readlinkSync(full),
        leads = resolve(dirname(full), target)
      if (!isAbsolute(target) && leads !== root && !leads.startsWith(root + sep))
        throw Error(full + ' is a relative link out of its folder and would break. Make it absolute first. Nothing was moved.')
    } else if (is.isFile() && /\.(sqlite|lock)$/.test(path) && held(full))
      throw Error(
        (path === 'engine-owner.sqlite' ? 'The server is running on ' + root : full + ' is in use') +
          '. Stop what is using it first. Nothing was moved.',
      )
  }
}

// Removes a folder that holds nothing but empty folders; anything else in it stays, and so does the folder.
function removeEmpty(path: string) {
  if (!at(path)?.isDirectory()) return
  for (const entry of readdirSync(path)) removeEmpty(join(path, entry))
  if (!readdirSync(path).length) rmdirSync(path)
}

// Leaves the link at the earlier place. A process that began before the move may have made the folder again, empty.
function leaveLink(now: string, earlier: string, link: typeof symlinkSync) {
  for (let tries = 0; ; tries++)
    try {
      return link(now, earlier)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || tries === 3) throw e
      removeEmpty(earlier)
    }
}

// A move that stopped between the rename and the link leaves state only at the new place, where an older release does
// not look. The copy under backups shows the move was begun, so the link is left now. The CLI's place goes first: the
// others sit inside it.
function restoreLinks(state: string, all: ReturnType<typeof places>['all'], named: Partial<Record<Place, string | undefined>>, link: typeof symlinkSync) {
  const copies = at(join(state, 'backups')) ? readdirSync(join(state, 'backups')) : []
  const begun = (place: Place) => copies.some((copy) => copy.startsWith(place + '-'))
  const said: string[] = []
  for (const place of ['cli', 'hosts', 'keeper', 'agents', 'server'] as const) {
    const { now, earlier } = all[place]
    // A place named by its variable is not looked at.
    if (named[place] || !begun(place) || !holds(place, now)) continue
    // A folder made again at the old place is replaced only if it holds nothing but folders, as during a move.
    const found = at(earlier)
    const empty = !found || (found.isDirectory() && walk(earlier).every((path) => lstatSync(join(earlier, path)).isDirectory()))
    if (!empty) continue
    mkdirSync(dirname(earlier), { recursive: true, mode: 0o700 })
    leaveLink(now, earlier, link)
    said.push('Restored the link from ' + earlier + ' to ' + now + ', which an interrupted move had not left.')
  }
  // The same for the links to the folders that sat inside the CLI's earlier place.
  if (begun('cli') && at(all.cli.earlier)?.isSymbolicLink()) linkInside(all)
  return said
}

function linkInside(all: ReturnType<typeof places>['all']) {
  for (const place of ['hosts', 'keeper', 'agents'] as const) {
    const inside = join(all.cli.now, place === 'hosts' ? 'hosts' : 'openpassword-' + place)
    if (at(all[place].now) && !at(inside)) symlinkSync(all[place].now, inside)
  }
}

export function migratePaths(
  home: string,
  env: Record<string, string | undefined>,
  running: string[],
  platform: string = process.platform,
  link: typeof symlinkSync = symlinkSync,
) {
  const { state, all } = places(home, platform)
  mkdirSync(state, { recursive: true, mode: 0o700 })
  // Refused while any process uses an earlier place; one that starts now waits until this is let go.
  const guard = new DatabaseSync(migrationLock(state))
  try {
    try {
      guard.exec('PRAGMA busy_timeout=5000; BEGIN EXCLUSIVE')
    } catch {
      throw Error('Another openpassword process is using the state (a server, bridge, MCP server, keeper or another command). Stop it first. Nothing was moved.')
    }
    return moveState(home, env, running, state, all, link)
  } finally {
    guard.close()
  }
}

function moveState(
  home: string,
  env: Record<string, string | undefined>,
  running: string[],
  state: string,
  all: ReturnType<typeof places>['all'],
  link: typeof symlinkSync,
) {
  const named: Partial<Record<Place, string | undefined>> = {
    hosts: env.OPENPASSWORD_HOST_HOME,
    keeper: env.OPENPASSWORD_KEEPER_HOME,
    agents: env.OPENPASSWORD_AGENT_HOME,
    server: env.OPENPASSWORD_HOME,
  }
  const restored = restoreLinks(state, all, named, link)
  // Everything is checked before anything moves.
  const move = (Object.keys(all) as Place[]).filter((place) => {
    const { now, earlier } = all[place]
    const lost = unreachable(earlier, home) ?? unreachable(now, home)
    if (lost && !named[place])
      throw Error(lost + ' is a link to a place that cannot be reached. Nothing was moved.')
    if (named[place] || at(earlier)?.isSymbolicLink() || !holds(place, earlier)) return false
    if (holds(place, now)) throw Error(`State exists in both ${earlier} and ${now}. Nothing was moved; keep one of them.`)
    if (at(now) && (!at(now)!.isDirectory() || readdirSync(now).length))
      throw Error(now + ' is in the way. Remove it first. Nothing was moved.')
    return true
  })
  if (!move.length) return restored.length ? restored : ['Nothing to move.']
  const open = running.find((command) => busy.test(command))
  if (open) throw Error('Stop this first, then run migrate-paths again: ' + open + '\nNothing was moved.')
  // A folder inside the CLI's that moves by itself is checked by itself.
  for (const place of move)
    check(
      all[place].earlier,
      place === 'cli' ? move.filter((p) => p !== 'cli' && p !== 'server').map((p) => all[p].earlier.slice(all.cli.earlier.length + 1)) : [],
    )
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const said: string[] = [...restored]
  for (const place of move) {
    const { now, earlier } = all[place],
      backup = join(state, 'backups', place + '-' + stamp)
    let renamed = false
    try {
      mkdirSync(dirname(now), { recursive: true, mode: 0o700 })
      mkdirSync(dirname(backup), { recursive: true, mode: 0o700 })
      cpSync(earlier, backup, {
        recursive: true,
        preserveTimestamps: true,
        verbatimSymlinks: true,
        filter: (from) => !lstatSync(from).isSocket(),
      })
      if (contents(earlier).join('\n') !== contents(backup).join('\n')) throw Error('it changed while it was copied')
      renameSync(earlier, now)
      renamed = true
      leaveLink(now, earlier, link)
    } catch (e) {
      // Put the folder back, unless something new is at its old place by now. The copy goes only if nothing was lost
      // from where it was: the folder never left, or is back.
      if (renamed && !at(earlier))
        try {
          renameSync(now, earlier)
          renamed = false
        } catch {
          // Reported below, with where everything is.
        }
      if (!renamed) rmSync(backup, { recursive: true, force: true })
      const what = renamed
        ? `${earlier} was moved to ${now}, but no link could be left at the old place (${(e as Error).message}). ` +
          `Look at both before going on; a copy as it was is in ${backup}.`
        : `${earlier} was not moved: ${(e as Error).message}`
      throw Error([...said, what].join('\n'))
    }
    said.push('Moved ' + earlier + ' to ' + now + ' (a copy as it was is in ' + backup + ').')
  }
  // The folders that sat inside the CLI's earlier place are reached through its link.
  if (move.includes('cli')) linkInside(all)
  return said
}

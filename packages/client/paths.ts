import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Whether a place already holds state: anything there but an empty directory, or entries named in `others` (which
// belong to another tool sharing the directory). A missing place holds none.
function holdsState(place: string, others: readonly string[] = []): boolean {
  try {
    return readdirSync(place).some((entry) => !others.includes(entry))
  } catch (e) {
    // A file, or a directory this account cannot list, is something there: treat it as state, never as empty.
    return (e as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

// Whether a place holds an entry matching `pattern`. A place that cannot be listed holds none that can be told.
function holdsEntry(place: string, pattern: RegExp): boolean {
  try {
    return readdirSync(place).some((entry) => pattern.test(entry))
  } catch {
    return false
  }
}

// Whether everything in a place (but `others`) is what a finished or abandoned act leaves behind.
function onlyLeftovers(
  place: string,
  leftover: (path: string) => boolean,
  others: readonly string[] = [],
): boolean {
  try {
    return readdirSync(place).every((entry) => others.includes(entry) || leftover(join(place, entry)))
  } catch {
    return false
  }
}

// Where a tool keeps its durable state when no explicit setting names a place. Without ZEO_ROOT it is the earlier
// place, as documented for people running OpenPassword on their own machine. On a host with a ZEO_ROOT (one root for
// everything a host's tools install and write) it is `$ZEO_ROOT/state/<tool>`, unless only the earlier place holds
// state: then that state is used where it is, never hidden behind a new or empty directory, and never moved. If both
// hold state, which one is meant cannot be told, so this refuses and names both rather than pick one. `others` names
// entries of the earlier place that another tool keeps there (the CLI's `~/.config/openpassword` also holds the host
// bridge's `hosts/`); they are not this tool's state. With `settled`, a place holding only leftovers does not conflict
// with a place holding an active entry: the active one is used, and the leftovers stay where they are.
export function stateDir(
  tool: string,
  earlier: string,
  env: Record<string, string | undefined> = process.env,
  others: readonly string[] = [],
  settled?: { active: RegExp; leftover: (path: string) => boolean },
): string {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(tool)) throw Error('Invalid tool name')
  const root = env.ZEO_ROOT
  if (!root) return earlier
  if (!isAbsolute(root)) throw Error('ZEO_ROOT must be an absolute path')
  const place = join(root, 'state', tool)
  const inRoot = holdsState(place),
    inEarlier = holdsState(earlier, others)
  if (inRoot && inEarlier && settled) {
    if (holdsEntry(earlier, settled.active) && onlyLeftovers(place, settled.leftover)) return earlier
    if (holdsEntry(place, settled.active) && onlyLeftovers(earlier, settled.leftover, others)) return place
  }
  if (inRoot && inEarlier)
    throw Error(
      `${tool} state exists in both ${earlier} and ${place}; keep one of them (move or remove the other), ` +
        'or name the place explicitly',
    )
  return inEarlier ? earlier : place
}

// The places a person's own installation keeps state: the ac.zeo ones, and where earlier releases kept it. Service
// installations name their places with OPENPASSWORD_HOME and the like, and are not moved by this.
export type Place = 'cli' | 'hosts' | 'keeper' | 'agents' | 'server'
export function places(home: string, platform: string = process.platform) {
  const config = join(home, '.config/ac.zeo/openpassword'),
    state =
      platform === 'darwin'
        ? join(home, 'Library/Application Support/ac.zeo.openpassword')
        : join(home, '.local/share/ac.zeo/openpassword'),
    old = join(home, '.config/openpassword')
  // In the order they are moved: what sits inside the CLI's earlier place goes before the CLI's own.
  const all: Record<Place, { now: string; earlier: string }> = {
    hosts: { now: join(state, 'hosts'), earlier: join(old, 'hosts') },
    keeper: { now: join(state, 'openpassword-keeper'), earlier: join(old, 'openpassword-keeper') },
    agents: { now: join(state, 'openpassword-agents'), earlier: join(old, 'openpassword-agents') },
    cli: { now: config, earlier: old },
    server: { now: join(state, 'server'), earlier: join(home, '.openpassword') },
  }
  return { config, state, all }
}

// What in a place is not its state: the other tools' folders inside the CLI's, and a bridge's socket and lock.
export const notState = (place: Place, entry: string) =>
  /\.sock(\.lock)?$/.test(entry) || (place === 'cli' && /^(hosts|openpassword-keeper|openpassword-agents)$/.test(entry))

export const holds = (place: Place, path: string) => {
  try {
    return readdirSync(path).some((entry) => !notState(place, entry))
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

const same = (a: string, b: string) => {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}

// A link on the way to `path` whose target cannot be reached now, such as one to a disk that is not mounted. State may
// be behind it, so it is never taken for a place with nothing in it.
export function unreachable(path: string, home: string): string | undefined {
  for (let at = path; at !== home && at !== dirname(at); at = dirname(at)) {
    try {
      if (lstatSync(at).isSymbolicLink() && !existsSync(at)) return at
    } catch {
      // Nothing by this name, or behind a link further up: go on to that one.
    }
  }
}

// Held exclusively by `migrate-paths` while it moves folders. Every other process holds it shared while it chooses a
// place, and one that chose an earlier place keeps it for as long as it lives. So nothing moves under a process using
// an earlier place, and one that starts during a move waits for the move to finish before it chooses. The system lets
// go however a process ends.
export const migrationLock = (state: string) => join(state, 'migrate.lock')
const kept = new Map<string, DatabaseSync>()
function keepPlaces(state: string, wait: number) {
  if (kept.has(state)) return
  let lock: DatabaseSync
  try {
    mkdirSync(state, { recursive: true, mode: 0o700 })
    lock = new DatabaseSync(migrationLock(state))
  } catch {
    return // An account that cannot write here cannot move anything either.
  }
  try {
    lock.exec(`PRAGMA busy_timeout=${Math.trunc(wait)}; BEGIN; SELECT count(*) FROM sqlite_master`)
  } catch {
    lock.close()
    throw Error('openpassword: `openpassword migrate-paths` is moving the state. Try again when it has finished.')
  }
  kept.set(state, lock)
}
// For `migrate-paths` itself, which chose its own places before it knew it would move them.
export function releasePlaces() {
  for (const lock of kept.values()) lock.close()
  kept.clear()
}

// Which of the two places to use. State only in the earlier one is used where it is, with a word about moving it; state
// in both cannot be told apart and is refused. A link left by `migrate-paths` makes them one place.
let told = false
export function personalPlace(
  place: Place,
  home: string,
  platform: string = process.platform,
  say: (line: string) => void = (line) => {
    if (!told) console.error(line)
    told = true
  },
  wait = 20000,
): string {
  const { state, all } = places(home, platform),
    { now, earlier } = all[place]
  const choose = () => {
    const lost = unreachable(earlier, home) ?? unreachable(now, home)
    if (lost)
      throw Error(`openpassword: ${lost} is a link to ${readlinkSync(lost)}, which cannot be reached. Make it available, or remove the link.`)
    if (!holds(place, earlier) || same(earlier, now)) return now
    if (holds(place, now))
      throw Error(
        `openpassword state exists in both ${earlier} and ${now}; keep one of them (move or remove the other), ` +
          'or name the place explicitly',
      )
    return earlier
  }
  const held = kept.has(state),
    begun = () => existsSync(migrationLock(state))
  let chosen: string | undefined
  try {
    // Where a move has ever begun, hold before looking: half way through one, the new place looks like the answer.
    if (begun()) keepPlaces(state, wait)
    chosen = choose()
    // Look again once held, if it was not: a move may have begun or finished since.
    if (!kept.has(state) && (chosen === earlier || begun())) {
      keepPlaces(state, wait)
      chosen = choose()
    }
  } finally {
    if (chosen !== earlier && !held) {
      kept.get(state)?.close()
      kept.delete(state)
    }
  }
  if (chosen === earlier) say('openpassword: state is still in ' + earlier + '. Move it with `openpassword migrate-paths`.')
  return chosen
}

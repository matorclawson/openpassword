// An agent asks for keys by name and receives them once the owner (or a standing rule of the owner's) approves:
//   openpassword secret exec  --agent S --secret VAR=NAME ... --purpose TEXT -- COMMAND   (environment of COMMAND only)
//   openpassword secret file  --agent S --secret VAR=NAME ... --purpose TEXT --to PATH    (a .env file under ZEO_ROOT)
//   openpassword secret drop  --agent S [--to PATH]                                       (delete such files now)
//   openpassword secret keeper                                                           (deletes them when due)
// A value is never printed, logged or put in an argument. The file is mode 0600, owned by the account that asked, and
// the keeper deletes it at its end time, on revoke, and when the broker cannot be reached to learn of a revoke.
import { spawn } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { constants, homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { OpenPassword } from '@openpassword/client'
import { hostProof } from '@openpassword/client/host-proof'
import { stateDir } from '@openpassword/client/paths'
import { reservedName, secretWaitExit } from './secret-exec.js'

export const secretAccessUsage = [
  'Usage: openpassword secret exec --agent AGENT --secret VARIABLE=NAME [--secret ...] --purpose TEXT [--hours N] [--wait SECONDS] -- COMMAND [ARGS...]',
  '       openpassword secret file --agent AGENT --secret VARIABLE=NAME [--secret ...] --purpose TEXT [--hours N] [--wait SECONDS] --to PATH-UNDER-ZEO_ROOT',
  '       openpassword secret drop --agent AGENT [--to PATH-UNDER-ZEO_ROOT]',
  '       openpassword secret keeper',
].join('\n')
// How long the keeper keeps a file while it cannot ask the broker whether the access still stands.
export const unreachableLimitMs = 300000

export type SecretAccessDeps = {
  origin: string
  env?: NodeJS.ProcessEnv
  uid?: number
  now?: () => number
  pollMs?: number
  // Places a ZEO_ROOT may not be, or be inside.
  forbiddenRoots?: string[]
  // Starts the keeper in the background, if one is not already running.
  startKeeper?: () => void
  say?: (line: string) => void
}

// Whether this is the form that asks by name. `secret exec --env` is the older one, and what follows `--` belongs to
// the command being run, whatever it looks like.
export function asksByName(args: string[]) {
  const end = args.indexOf('--')
  return args[0] !== 'exec' || args.slice(0, end < 0 ? args.length : end).includes('--secret')
}

type Wanted = { variable: string; name: string }
type Options = {
  agent: string
  wanted: Wanted[]
  purpose: string
  hours: number
  waitMs: number
  to?: string
  command: string[]
}

export function parseSecretAccess(verb: 'exec' | 'file' | 'drop', args: string[], env: NodeJS.ProcessEnv): Options {
  const split = args.indexOf('--')
  const options = verb === 'exec' && split >= 0 ? args.slice(0, split) : args
  const command = verb === 'exec' && split >= 0 ? args.slice(split + 1) : []
  const wanted: Wanted[] = []
  const single = new Map<string, string>()
  for (let i = 0; i < options.length; i += 2) {
    const [flag, value] = [options[i], options[i + 1]]
    if (value === undefined) throw Error(secretAccessUsage)
    if (flag === '--secret') {
      const match = /^([A-Za-z_][A-Za-z0-9_]{0,127})=(.{1,100})$/s.exec(value)
      if (!match) throw Error('Give each key as VARIABLE=NAME: the variable to set and what you call the key')
      const [, variable, name] = match
      if (reservedName.test(variable)) throw Error(variable + ' cannot hold a key')
      if (wanted.some((w) => w.variable === variable)) throw Error(variable + ' is named twice')
      wanted.push({ variable, name: name.trim() })
    } else if (['--agent', '--purpose', '--hours', '--wait', '--to'].includes(flag) && !single.has(flag))
      single.set(flag, value)
    else throw Error(secretAccessUsage)
  }
  const agent = single.get('--agent') ?? env.OPENPASSWORD_AGENT ?? ''
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(agent)) throw Error('Name the agent with --agent or OPENPASSWORD_AGENT')
  const to = single.get('--to')
  const hours = Number(single.get('--hours') ?? 8)
  const wait = Number(single.get('--wait') ?? env.OPENPASSWORD_SECRET_WAIT ?? 120)
  if (!Number.isInteger(hours) || hours < 1 || hours > 720) throw Error('--hours is a whole number from 1 to 720')
  if (!Number.isFinite(wait) || wait < 0 || wait > 3600) throw Error('--wait is a number of seconds from 0 to 3600')
  const purpose = (single.get('--purpose') ?? '').trim()
  if (verb !== 'drop') {
    if (!wanted.length || !purpose || purpose.length > 200) throw Error(secretAccessUsage)
    if (verb === 'exec' && (!command.length || to !== undefined)) throw Error(secretAccessUsage)
    if (verb === 'file' && to === undefined) throw Error(secretAccessUsage)
  } else if (wanted.length || purpose) throw Error(secretAccessUsage)
  return { agent, wanted, purpose, hours, waitMs: wait * 1000, to, command }
}

// ---- Where the file may be ----

const inside = (child: string, parent: string) => child === parent || child.startsWith(parent + sep)

// The real ZEO_ROOT. A home directory and the temporary directory are refused: what is there is swept, synced or read
// by others in ways a key must not be.
export function zeoRoot(env: NodeJS.ProcessEnv, forbidden = [homedir(), '/tmp', '/private/tmp']) {
  if (!env.ZEO_ROOT || !isAbsolute(env.ZEO_ROOT)) throw Error('Set ZEO_ROOT to the host’s absolute root directory')
  const root = realpathSync(env.ZEO_ROOT)
  if (root === sep || forbidden.some((place) => inside(root, place)))
    throw Error('ZEO_ROOT may not be /, a home directory or a temporary directory')
  return root
}

// The target of a key file, after every check, creating the directories on the way. Returns its absolute path.
export function keyFilePath(root: string, to: string, uid: number) {
  const path = resolve(root, to)
  if (to.split(/[\\/]/).includes('..') || path === root || !inside(path, root))
    throw Error('--to names a file under ZEO_ROOT, without “..”')
  let dir = root
  for (const part of relative(root, dirname(path)).split(sep).filter(Boolean)) {
    dir = join(dir, part)
    try {
      mkdirSync(dir, { mode: 0o700 })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw Error('Cannot create the directory ' + dir)
    }
    if (!lstatSync(dir).isDirectory()) throw Error(dir + ' is not a plain directory (a link is refused)')
  }
  const parent = statSync(dir)
  if (parent.uid !== uid || parent.mode & 0o022)
    throw Error('The directory ' + dir + ' must belong to this account and not be writable by others')
  // A file inside a work tree gets committed sooner or later.
  for (let up = dir; ; up = dirname(up)) {
    if (exists(join(up, '.git'))) throw Error(dir + ' is inside a git repository')
    if (dirname(up) === up) break
  }
  return path
}
function exists(path: string) {
  try {
    lstatSync(path)
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR')
      return false
    throw e
  }
}

export function envLine(variable: string, value: string) {
  if (/[\0\r\n]/.test(value)) throw Error(variable + ': the key has more than one line, so it cannot go in a .env file')
  if (/^[A-Za-z0-9_.:\/+=@-]*$/.test(value)) return variable + '=' + value + '\n'
  // Single quotes are literal to a shell and to .env readers alike; a value holding one has no form both read.
  if (value.includes("'")) throw Error(variable + ': the key holds a quote, so it cannot go in a .env file')
  return variable + "='" + value + "'\n"
}

// ---- What the keeper must delete ----

type Entry = {
  path: string
  origin: string
  agent: string
  dev: string
  ino: string
  expires: number
  requests: string
  contacted: number
  // Set once the file is gone, until the broker has recorded why.
  gone: string | null
}
// Each account keeps its own, even where a whole host shares one ZEO_ROOT: an agent key another account could use would
// not be an agent key.
const accountDir = (env: NodeJS.ProcessEnv, tool: string) =>
  stateDir(tool + '-' + process.getuid!(), join(homedir(), '.config/openpassword', tool), env)
const keeperDir = (env: NodeJS.ProcessEnv) => env.OPENPASSWORD_KEEPER_HOME || accountDir(env, 'openpassword-keeper')
const agentsDir = (env: NodeJS.ProcessEnv) => env.OPENPASSWORD_AGENT_HOME || accountDir(env, 'openpassword-agents')

function ledger(env: NodeJS.ProcessEnv) {
  const dir = keeperDir(env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, 'files.sqlite'))
  db.exec(
    'PRAGMA busy_timeout=10000; CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY,origin TEXT NOT NULL,agent TEXT NOT NULL,dev TEXT NOT NULL,ino TEXT NOT NULL,expires INTEGER NOT NULL,requests TEXT NOT NULL,contacted INTEGER NOT NULL,gone TEXT)',
  )
  return db
}
const entries = (db: DatabaseSync) => db.prepare('SELECT * FROM files').all() as unknown as Entry[]
// Whether what is at the path is still the file this tool wrote.
function ours(entry: Entry) {
  try {
    const found = lstatSync(entry.path, { bigint: true })
    return found.isFile() && String(found.dev) === entry.dev && String(found.ino) === entry.ino
  } catch {
    return false
  }
}
function erase(db: DatabaseSync, entry: Entry, reason: string) {
  if (ours(entry)) unlinkSync(entry.path)
  db.prepare('UPDATE files SET gone=? WHERE path=?').run(reason, entry.path)
}

// ---- The agent and the broker ----

type Agent = { key: string; public: string }
function agentKey(env: NodeJS.ProcessEnv, origin: string, agent: string): Agent {
  const dir = agentsDir(env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const held = statSync(dir)
  if (held.uid !== process.getuid!() || held.mode & 0o077) throw Error('The agent key directory must be private: ' + dir)
  const path = join(dir, createHash('sha256').update(origin).digest('hex').slice(0, 16) + '-' + agent + '.pem')
  try {
    const { privateKey } = generateKeyPairSync('ed25519')
    const fd = openSync(path, 'wx', 0o600)
    try {
      writeSync(fd, privateKey.export({ format: 'pem', type: 'pkcs8' }).toString())
    } finally {
      closeSync(fd)
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  if (statSync(path).mode & 0o077) throw Error('The agent key must be private: ' + path)
  const key = readFileSync(path, 'utf8')
  return { key, public: createPublicKey(key).export({ format: 'jwk' }).x as string }
}
// A client whose every call carries the computer's proof and this agent's signature over that same proof.
function agentClient(origin: string, agent: Agent) {
  const key = createPrivateKey(agent.key)
  return new OpenPassword(origin, undefined, async (at, method, path, authorization, body) => {
    const headers = await hostProof(at, method, path, authorization, body)
    const proof = headers['OpenPassword-Host']
    if (!proof)
      throw Error(
        'Set OPENPASSWORD_HOST_SOCKET to the socket of `openpassword host serve`: a key is only sent to a connected computer',
      )
    const message = [
      'OpenPassword.agent.1',
      at,
      method,
      path,
      createHash('sha256').update(body).digest('hex'),
      proof,
    ].join('\n')
    return { ...headers, 'OpenPassword-Agent': sign(null, Buffer.from(message), key).toString('base64url') }
  })
}
type Answer = { id: string; state: string; expires_at: string | null; approve_url: string }

// ---- Deleting when due ----

// One pass over the files: delete what is past its end, revoked, or unconfirmable for too long, then tell the broker.
export async function sweep(deps: SecretAccessDeps) {
  const env = deps.env ?? process.env,
    now = deps.now ?? Date.now
  const db = ledger(env)
  try {
    for (const entry of entries(db)) {
      const ids = JSON.parse(entry.requests) as string[]
      // Without the agent key there is nothing to ask with; the end time still applies.
      let client: OpenPassword | undefined
      try {
        client = agentClient(entry.origin, agentKey(env, entry.origin, entry.agent))
      } catch {
        client = undefined
      }
      if (!entry.gone) {
        if (now() >= entry.expires) erase(db, entry, 'expired')
        else if (!exists(entry.path)) erase(db, entry, 'dropped')
        else {
          try {
            if (!client) throw Error('No agent key')
            for (const id of ids) {
              const { state } = await client.request<Answer>('/v1/secrets/requests/' + id + '/status', {})
              if (state !== 'approved') {
                erase(db, entry, state === 'expired' ? 'expired' : 'revoked')
                break
              }
            }
            db.prepare('UPDATE files SET contacted=? WHERE path=?').run(now(), entry.path)
          } catch (e) {
            const status = (e as { status?: number }).status
            // The broker answered that this computer or agent no longer has it.
            if (status === 403 || status === 404) erase(db, entry, 'revoked')
            else if (now() - entry.contacted >= unreachableLimitMs) erase(db, entry, 'unreachable')
          }
        }
      }
      const gone = db.prepare('SELECT gone FROM files WHERE path=?').get(entry.path)?.gone
      if (!gone) continue
      try {
        if (!client) throw Error('No agent key')
        for (const id of ids) await client.request('/v1/secrets/requests/' + id + '/release', { reason: gone })
        db.prepare('DELETE FROM files WHERE path=? AND gone IS NOT NULL').run(entry.path)
      } catch (e) {
        const status = (e as { status?: number }).status
        // Nothing can be told to a broker that no longer knows this computer; otherwise it is told on a later pass.
        if (status === 403 || status === 404 || now() >= entry.expires + 86400000)
          db.prepare('DELETE FROM files WHERE path=? AND gone IS NOT NULL').run(entry.path)
      }
    }
  } finally {
    db.close()
  }
}

// Runs until there has been nothing to watch for a while. One per account: a second one finds the lock held and ends.
export async function keeper(deps: SecretAccessDeps, idleMs = 60000) {
  const env = deps.env ?? process.env
  const dir = keeperDir(env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lock = new DatabaseSync(join(dir, 'keeper.lock'))
  try {
    lock.exec('BEGIN EXCLUSIVE')
  } catch {
    lock.close()
    return
  }
  let idleSince: number | undefined
  for (;;) {
    try {
      await sweep(deps)
    } catch (e) {
      appendFileSync(join(dir, 'keeper.log'), new Date().toISOString() + ' ' + (e as Error).message + '\n', {
        mode: 0o600,
      })
    }
    const db = ledger(env)
    try {
      // Held while deciding to end, so a file added meanwhile waits, and its own keeper then finds the lock free.
      db.exec('BEGIN IMMEDIATE')
      if (entries(db).length) idleSince = undefined
      else if ((idleSince ??= Date.now()) + idleMs <= Date.now()) {
        lock.close()
        db.exec('COMMIT')
        return
      }
      db.exec('COMMIT')
    } finally {
      db.close()
    }
    await new Promise((done) => setTimeout(done, deps.pollMs ?? 5000))
  }
}

// ---- The commands ----

class Waiting extends Error {
  readonly exitCode = secretWaitExit
  constructor(url: string) {
    super('The owner has not approved yet: ' + url + '. Run the same command again after approving')
  }
}

// Asks for every key first, so the owner sees them together, then waits for all of them.
async function approved(client: OpenPassword, agent: Agent, o: Options, deps: SecretAccessDeps) {
  const answers: { variable: string; name: string; id: string; state: string; url: string }[] = []
  for (const { variable, name } of o.wanted) {
    const a = await client.request<Answer>('/v1/secrets/requests', {
      agent: o.agent,
      key: agent.public,
      name,
      purpose: o.purpose,
      hours: o.hours,
    })
    answers.push({ variable, name, id: a.id, state: a.state, url: a.approve_url })
  }
  const until = Date.now() + o.waitMs
  let told = false
  for (;;) {
    const refused = answers.find((a) => !['waiting', 'approved'].includes(a.state))
    if (refused) throw Error(refused.variable + ': the request for “' + refused.name + '” is ' + refused.state)
    const waiting = answers.filter((a) => a.state === 'waiting')
    if (!waiting.length) return answers
    if (!told) {
      told = true
      const digits = createHash('sha256').update(Buffer.from(agent.public, 'base64url')).digest('hex').slice(0, 16)
      ;(deps.say ?? console.error)(
        'Waiting for the owner to approve ' +
          waiting.map((a) => '“' + a.name + '”').join(', ') +
          ' at ' +
          waiting[0].url +
          ' (agent ' +
          o.agent +
          ', key fingerprint ' +
          digits.replace(/(.{4})(?!$)/g, '$1 ') +
          ')',
      )
    }
    if (Date.now() >= until) throw new Waiting(waiting[0].url)
    await new Promise((done) => setTimeout(done, deps.pollMs ?? 3000))
    for (const a of waiting)
      a.state = (await client.request<Answer>('/v1/secrets/requests/' + a.id + '/status', {})).state
  }
}
async function issue(client: OpenPassword, id: string, delivery: 'command' | 'file') {
  const a = await client.request<{ value: string; expires_at: string }>('/v1/secrets/requests/' + id + '/issue', {
    delivery,
  })
  return { value: a.value, expires: Date.parse(a.expires_at) }
}

async function toFile(o: Options, client: OpenPassword, agent: Agent, deps: SecretAccessDeps) {
  const env = deps.env ?? process.env,
    uid = deps.uid ?? process.getuid!()
  // Every check on the place comes before anything is asked for.
  const path = keyFilePath(zeoRoot(env, deps.forbiddenRoots), o.to!, uid)
  const earlier = () => {
    const db = ledger(env)
    try {
      const entry = db.prepare('SELECT * FROM files WHERE path=?').get(path) as unknown as Entry | undefined
      if (exists(path) && !(entry && ours(entry)))
        throw Error(path + ' already exists and was not written by this tool; it is left as it is')
      return entry
    } finally {
      db.close()
    }
  }
  earlier()
  const answers = await approved(client, agent, o, deps)
  let text = '',
    expires = Infinity
  for (const a of answers) {
    const key = await issue(client, a.id, 'file')
    text += envLine(a.variable, key.value)
    expires = Math.min(expires, key.expires)
  }
  const replaced = earlier()
  const temporary = path + '.' + randomBytes(6).toString('hex') + '.part'
  const db = ledger(env)
  try {
    const fd = openSync(temporary, 'wx', 0o600)
    let made: { dev: bigint; ino: bigint }
    try {
      made = lstatSync(temporary, { bigint: true })
      // Recorded before the key is in it, so that whatever is written is also deleted.
      db.prepare('INSERT OR REPLACE INTO files VALUES(?,?,?,?,?,?,?,?,NULL)').run(
        path,
        client.origin,
        o.agent,
        String(made.dev),
        String(made.ino),
        expires,
        JSON.stringify(answers.map((a) => a.id)),
        (deps.now ?? Date.now)(),
      )
      writeSync(fd, text)
    } finally {
      closeSync(fd)
    }
    // A new file is linked into place, which fails rather than replace something that appeared meanwhile.
    if (replaced && exists(path)) renameSync(temporary, path)
    else linkSync(temporary, path)
  } finally {
    if (exists(temporary)) unlinkSync(temporary)
    db.close()
  }
  ;(deps.startKeeper ?? (() => {}))()
  ;(deps.say ?? console.error)(
    'Wrote ' + answers.map((a) => a.variable).join(', ') + ' to ' + path + ', deleted at ' + new Date(expires).toISOString(),
  )
}

async function toCommand(o: Options, client: OpenPassword, agent: Agent, deps: SecretAccessDeps) {
  const env = deps.env ?? process.env
  for (const { variable } of o.wanted)
    if (env[variable] !== undefined) throw Error(variable + ' is already set in this environment; unset it first')
  const base = { ...env }
  const values: Record<string, string> = {}
  for (const a of await approved(client, agent, o, deps))
    values[a.variable] = (await issue(client, a.id, 'command')).value
  const child = spawn(o.command[0], o.command.slice(1), { stdio: 'inherit', env: { ...base, ...values } })
  const forward = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map((s) => [s, () => child.kill(s)] as const)
  for (const [s, h] of forward) process.on(s, h)
  return new Promise<number>((done, fail) => {
    const end = () => forward.forEach(([s, h]) => process.off(s, h))
    child.on('error', (e) => {
      end()
      fail(Error('Could not start the command: ' + (e as NodeJS.ErrnoException).code))
    })
    child.on('exit', (code, signal) => {
      end()
      done(code ?? 128 + (signal ? (constants.signals[signal] ?? 0) : 0))
    })
  })
}

// Returns the exit status.
export async function secretAccessCommand(verb: string, args: string[], deps: SecretAccessDeps): Promise<number> {
  const env = deps.env ?? process.env
  if (verb === 'keeper') {
    await keeper(deps)
    return 0
  }
  if (verb !== 'exec' && verb !== 'file' && verb !== 'drop') throw Error(secretAccessUsage)
  const o = parseSecretAccess(verb, args, env)
  // A file left past its end by a stopped keeper goes before anything else happens.
  await sweep(deps)
  if (verb === 'drop') {
    const only = o.to === undefined ? undefined : resolve(zeoRoot(env, deps.forbiddenRoots), o.to)
    const db = ledger(env)
    try {
      for (const entry of entries(db))
        if (entry.agent === o.agent && !entry.gone && (!only || entry.path === only)) erase(db, entry, 'dropped')
    } finally {
      db.close()
    }
    await sweep(deps)
    return 0
  }
  const origin = new URL(deps.origin).origin
  const agent = agentKey(env, origin, o.agent)
  const client = agentClient(origin, agent)
  if (verb === 'exec') return toCommand(o, client, agent, deps)
  await toFile(o, client, agent, deps)
  return 0
}

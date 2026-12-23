// The root side of the console's Upgrade button. Run by ac.zeo.openpassword.upgrade-apply.service when a request lands in
// the spool's inbox. The broker that wrote the request is the less trusted party: the request only names a staged archive,
// and everything that matters is checked here again, on a private copy, before deploy/upgrade.sh (which holds the lock,
// the journal and the rollback) is asked to install it.
//
//   node deploy/upgrade-apply.ts            the real paths
//   (tests call `apply` with their own paths and a stand-in installer)
import * as fs from 'node:fs'
import { join, dirname, resolve, sep } from 'node:path'
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import { spawnSync } from 'node:child_process'

export const requestSchema = 'openpassword.upgrade-request/1'
export const outcomeSchema = 'openpassword.upgrade-outcome/1'
// What the release signature covers: the exact file, version, commit and digest, so a signature cannot be moved to another.
export const signedMessage = (name: string, version: string, commit: string, sha256: string) =>
  ['openpassword.release.1', name, version, commit, sha256].join('\n') + '\n'

export type Paths = {
  // The broker-writable spool: staging/ holds archives, inbox/ requests, rejected/ what was refused.
  spool: string
  // Root-owned, world-readable: last-upgrade.json lives here, where the broker can read it and cannot replace it.
  state: string
  // A root-owned public key (PEM). Without it nothing installs unless the unsigned marker exists.
  trust: string
  unsignedMarker: string
  // Where private copies are made, and the installer to call with --install.
  scratch: string
  installer: string
  running: () => string
  // For tests: the owner every protected file must have (0 for root).
  rootUid?: number
}
export const realPaths = (): Paths => ({
  spool: '/var/lib/openpassword/updates',
  state: '/var/lib/openpassword-upgrade',
  trust: '/etc/openpassword/release-trust.pub',
  unsignedMarker: '/etc/openpassword/release-trust.unsigned-ok',
  scratch: '/opt/openpassword/upgrade-state',
  installer: '/opt/openpassword/current/deploy/upgrade.sh',
  running: () => JSON.parse(fs.readFileSync('/opt/openpassword/current/package.json', 'utf8')).version,
})

const semver = /^(\d+)\.(\d+)\.(\d+)$/
const hex = (n: number) => new RegExp('^[a-f0-9]{' + n + '}$')
export type Request = {
  schema: typeof requestSchema
  version: string
  commit: string
  sha256: string
  archive: string
  signature: string | null
  requested_by: string
  requested_at: string
}
const members = ['schema', 'version', 'commit', 'sha256', 'archive', 'signature', 'requested_by', 'requested_at']

class Refused extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}
const refuse = (code: string, message: string): never => {
  throw new Refused(code, message)
}

// The request as written, or why it is not one. No member is optional and none may be added.
export function parseRequest(text: string): Request {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return refuse('malformed', 'The request is not JSON')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return refuse('malformed', 'The request is not an object')
  const r = value as Record<string, unknown>
  const keys = Object.keys(r)
  if (keys.length !== members.length || !members.every((m) => keys.includes(m))) return refuse('malformed', 'The request has other members than expected')
  if (r.schema !== requestSchema) return refuse('malformed', 'Unknown request version')
  const text1 = (k: string, re: RegExp) => (typeof r[k] === 'string' && re.test(r[k] as string) ? (r[k] as string) : refuse('malformed', k + ' is not valid'))
  text1('version', semver)
  text1('commit', hex(40))
  text1('sha256', hex(64))
  text1('archive', /^staging\/[0-9.]+\/[A-Za-z0-9._-]{1,120}$/)
  if (r.signature !== null) text1('signature', /^staging\/[0-9.]+\/[A-Za-z0-9._-]{1,120}$/)
  text1('requested_by', /^[A-Za-z0-9_.@ -]{1,100}$/)
  text1('requested_at', /^\d{4}-\d\d-\d\dT[\d:.]+Z$/)
  return r as unknown as Request
}

export const newer = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.match(semver)!.slice(1).map(Number))
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]
  return false
}

const sha256 = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

// A regular file under the spool, reached with no link on the way, copied to `to` with mode 0600. The copy is what is used.
function copyOut(spool: string, relative: string, to: string, limit: number) {
  const base = fs.realpathSync(spool)
  const from = resolve(base, relative)
  if (!from.startsWith(base + sep)) return refuse('path', 'The archive is outside the spool')
  let at = base
  for (const part of relative.split('/')) {
    at = join(at, part)
    const s = fs.lstatSync(at)
    if (s.isSymbolicLink()) return refuse('path', 'A link on the way to the archive')
  }
  const s = fs.lstatSync(from)
  if (!s.isFile() || s.size > limit) return refuse('path', 'Not a regular file of a sensible size')
  const input = fs.openSync(from, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const output = fs.openSync(to, 'wx', 0o600)
    try {
      const buffer = Buffer.alloc(1 << 20)
      let n: number
      let total = 0
      while ((n = fs.readSync(input, buffer, 0, buffer.length, null)) > 0) {
        total += n
        if (total > limit) return refuse('path', 'Larger than allowed')
        fs.writeSync(output, buffer, 0, n)
      }
      fs.fsyncSync(output)
    } finally {
      fs.closeSync(output)
    }
  } finally {
    fs.closeSync(input)
  }
}

function writeOutcome(paths: Paths, outcome: Record<string, unknown>) {
  fs.mkdirSync(paths.state, { recursive: true, mode: 0o755 })
  const file = join(paths.state, 'last-upgrade.json')
  const temp = file + '.' + randomUUID()
  fs.writeFileSync(temp, JSON.stringify({ schema: outcomeSchema, ...outcome }) + '\n', { mode: 0o644, flag: 'wx' })
  fs.renameSync(temp, file)
}

// The trust key is a root-owned file nobody else can change: otherwise the check proves nothing.
function trustKey(paths: Paths) {
  let s: fs.Stats
  try {
    s = fs.lstatSync(paths.trust)
  } catch {
    return undefined
  }
  if (!s.isFile() || s.uid !== (paths.rootUid ?? 0) || (s.mode & 0o022) !== 0) return refuse('trust', 'The trust key is not a root-owned file only root can change')
  return createPublicKey(fs.readFileSync(paths.trust))
}
const unsignedAllowed = (paths: Paths) => {
  try {
    const s = fs.lstatSync(paths.unsignedMarker)
    return s.isFile() && s.uid === (paths.rootUid ?? 0) && (s.mode & 0o022) === 0
  } catch {
    return false
  }
}

export type Result = { state: string; code?: string; version?: string }

// One request from the inbox, start to end. Never throws for a bad request: it is moved to rejected/ and recorded.
export function apply(paths: Paths, file: string, now = () => new Date()): Result {
  const inbox = join(paths.spool, 'inbox')
  const at = () => now().toISOString()
  let request: Request | undefined
  let temp: string | undefined
  const reject = (code: string, message: string): Result => {
    try {
      fs.mkdirSync(join(paths.spool, 'rejected'), { recursive: true })
      fs.renameSync(join(inbox, file), join(paths.spool, 'rejected', Date.now() + '-' + file.replace(/[^A-Za-z0-9._-]/g, '_')))
    } catch {
      fs.rmSync(join(inbox, file), { force: true })
    }
    writeOutcome(paths, { state: 'rejected', code, message, version: request?.version ?? null, at: at() })
    return { state: 'rejected', code, version: request?.version }
  }
  try {
    const path = join(inbox, file)
    const s = fs.lstatSync(path)
    if (!s.isFile() || s.size > 4096) return reject('malformed', 'Not a small regular file')
    request = parseRequest(fs.readFileSync(path, 'utf8'))
    const running = paths.running()
    if (!newer(request.version, running)) return reject('not_newer', 'Version ' + request.version + ' is not newer than ' + running)
    fs.mkdirSync(paths.scratch, { recursive: true, mode: 0o700 })
    temp = fs.mkdtempSync(join(paths.scratch, 'apply-'))
    const archive = join(temp, 'archive')
    copyOut(paths.spool, request.archive, archive, 2 * 1024 ** 3)
    // Everything below reads the copy, so what was checked is what is installed.
    if (sha256(archive) !== request.sha256) return reject('digest', 'The archive does not match its digest')
    const key = trustKey(paths)
    let signed = false
    if (key) {
      if (!request.signature) return reject('unsigned', 'The release has no signature and a trust key is installed')
      const sig = join(temp, 'signature')
      copyOut(paths.spool, request.signature, sig, 4096)
      const name = request.archive.split('/').pop()!
      const ok = verify(null, Buffer.from(signedMessage(name, request.version, request.commit, request.sha256)), key, Buffer.from(fs.readFileSync(sig, 'utf8').trim(), 'base64'))
      if (!ok) return reject('signature', 'The signature does not verify against the trust key')
      signed = true
    } else if (!unsignedAllowed(paths)) {
      return reject('no_trust_key', 'No release trust key is installed, and unsigned upgrades are not allowed')
    }
    writeOutcome(paths, { state: 'installing', version: request.version, from: running, signed, at: at() })
    const run = spawnSync(paths.installer, ['--install', archive, request.sha256, request.version, request.commit], { encoding: 'utf8', timeout: 30 * 60_000 })
    fs.rmSync(join(inbox, file), { force: true })
    fs.rmSync(dirname(join(paths.spool, request.archive)), { recursive: true, force: true })
    if (run.status === 0) {
      writeOutcome(paths, { state: 'installed', version: request.version, from: running, signed, at: at() })
      return { state: 'installed', version: request.version }
    }
    // upgrade.sh rolls back by its own journal when the candidate fails its checks; what it says last is kept for the owner.
    const tail = String(run.stderr || run.stdout || '').trim().split('\n').slice(-3).join(' | ').slice(0, 300)
    writeOutcome(paths, { state: 'failed', code: 'installer', status: run.status, message: tail, version: request.version, from: running, signed, at: at() })
    return { state: 'failed', code: 'installer', version: request.version }
  } catch (e) {
    if (e instanceof Refused) return reject(e.code, e.message)
    return reject('error', String((e as Error).message).slice(0, 200))
  } finally {
    if (temp) fs.rmSync(temp, { recursive: true, force: true })
  }
}

// All waiting requests, oldest first, one at a time.
export function applyAll(paths: Paths) {
  const inbox = join(paths.spool, 'inbox')
  const files = fs.existsSync(inbox) ? fs.readdirSync(inbox).filter((f) => f.endsWith('.json')).sort() : []
  return files.map((f) => apply(paths, f))
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop()!) && process.argv[2] !== '--test') {
  const results = applyAll(realPaths())
  for (const r of results) console.log(JSON.stringify(r))
  process.exit(results.some((r) => r.state === 'failed') ? 1 : 0)
}

// The root side of the console's Upgrade button. Run by ac.zeo.openpassword.upgrade-apply.service when a request lands in
// the spool's inbox. The broker that wrote the request is the less trusted party: the request only names a staged archive,
// and everything that matters is checked here again, on a private copy, before deploy/upgrade.sh (which holds the lock,
// the journal and the rollback) is asked to install it.
//
//   node deploy/upgrade-apply.ts            the real paths
//   (tests call `apply` with their own paths and a stand-in installer)
import * as fs from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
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
  running: () =>
    JSON.parse(fs.readFileSync('/opt/openpassword/current/package.json', 'utf8')).version,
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
const members = [
  'schema',
  'version',
  'commit',
  'sha256',
  'archive',
  'signature',
  'requested_by',
  'requested_at',
]

// Run by plain node, which only strips types: no parameter properties or other syntax that needs transforming.
class Refused extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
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
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return refuse('malformed', 'The request is not an object')
  const r = value as Record<string, unknown>
  const keys = Object.keys(r)
  if (keys.length !== members.length || !members.every((m) => keys.includes(m)))
    return refuse('malformed', 'The request has other members than expected')
  if (r.schema !== requestSchema) return refuse('malformed', 'Unknown request version')
  const text1 = (k: string, re: RegExp) =>
    typeof r[k] === 'string' && re.test(r[k] as string)
      ? (r[k] as string)
      : refuse('malformed', k + ' is not valid')
  text1('version', semver)
  text1('commit', hex(40))
  text1('sha256', hex(64))
  const leaf = /^staging\/(\d+\.\d+\.\d+)\/([A-Za-z0-9][A-Za-z0-9._-]{0,119})$/
  // Both files live in the folder of the version asked for, and nowhere else.
  const inFolder = (k: string) => {
    const m = leaf.exec(r[k] as string)
    return m && m[1] === r.version && m[2] !== '..'
      ? undefined
      : refuse('malformed', k + ' is not in its version folder')
  }
  text1('archive', leaf)
  inFolder('archive')
  if (r.signature !== null) {
    text1('signature', leaf)
    inFolder('signature')
  }
  text1('requested_by', /^[A-Za-z0-9_.@ -]{1,100}$/)
  text1('requested_at', /^\d{4}-\d\d-\d\dT[\d:.]+Z$/)
  return r as unknown as Request
}

export const newer = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.match(semver)!.slice(1).map(Number))
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]
  return false
}

// The spool belongs to the broker, which can replace any path in it between one look and the next. So root never walks it: every
// touch of the spool is done by a copy of this program running as the spool's own owner (`--helper`), which can reach nothing the
// broker could not already reach. Root keeps to what the broker cannot write: a private copy in its scratch, which the helper
// fills through a descriptor root opened, and which root then reads, hashes and verifies for itself.
const own = fileURLToPath(import.meta.url)
// The spool is opened once, refusing a link, and everything about it is read from that descriptor: who owns it, and on Linux the
// directory the helper starts in (the descriptor's own entry under /proc), so a swap of the path after the open changes nothing.
export function openSpool(spool: string) {
  let fd: number
  try {
    fd = fs.openSync(
      spool,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
    )
  } catch {
    return refuse('path', 'The spool is not a plain directory')
  }
  const owner = fs.fstatSync(fd)
  return {
    fd,
    owner,
    cwd: process.platform === 'linux' ? '/proc/' + process.pid + '/fd/' + fd : spool,
  }
}
function helper(paths: Paths, args: string[], out?: number) {
  const spool = openSpool(paths.spool)
  try {
    const { uid, gid } = spool.owner
    const root = typeof process.getuid === 'function' && process.getuid() === 0
    if (root && uid === 0)
      return refuse('path', "The spool is owned by root, so it is not the broker's")
    const run = spawnSync(
      process.execPath,
      [...process.execArgv, own, '--helper', root ? '.' : paths.spool, ...args],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe', ...(out === undefined ? [] : [out])],
        maxBuffer: 1 << 20,
        timeout: 20 * 60_000,
        // The helper starts inside the spool, entered by root before the uid is dropped: it never has to walk the path to it,
        // which a DynamicUser broker keeps under a root-only /var/lib/private.
        ...(root ? { cwd: spool.cwd, uid, gid } : {}),
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } as unknown as NodeJS.ProcessEnv,
      },
    )
    if (run.status !== 0)
      return refuse(
        run.status === 3 ? 'path' : 'error',
        String(run.stderr || 'The spool helper failed')
          .trim()
          .split('\n')[0]
          .slice(0, 200),
      )
    return String(run.stdout)
  } finally {
    fs.closeSync(spool.fd)
  }
}

// What the helper does, as the broker's own uid. Nothing it says is trusted by root beyond bytes root will check again.
const refused = (message: string) => Object.assign(new Error(message), { code: 3 })
const plain = (path: string) => {
  if (!fs.lstatSync(path).isDirectory()) throw refused('A spool folder is not a plain directory')
}
// Nonblocking: opening a FIFO the broker left must not wait for a writer; what was opened is then checked to be a file.
const untrusted = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
function helperMain(spool: string, [op, a, b]: string[]) {
  const inbox = join(spool, 'inbox')
  if (op === 'list')
    return console.log(
      fs.existsSync(inbox)
        ? fs
            .readdirSync(inbox)
            .filter((f) => /^[A-Za-z0-9._-]+\.json$/.test(f))
            .sort()
            .join('\n')
        : '',
    )
  if (op === 'read-request') {
    plain(inbox)
    const fd = fs.openSync(join(inbox, a), untrusted)
    try {
      const f = fs.fstatSync(fd)
      if (!f.isFile() || f.size > 4096) throw refused('Not a small regular file')
      const buf = Buffer.alloc(f.size)
      fs.readSync(fd, buf, 0, f.size, 0)
      process.stdout.write(buf)
    } finally {
      fs.closeSync(fd)
    }
    return
  }
  if (op === 'copy') {
    // a is `staging/<version>/<name>`, b the byte limit; the bytes go to descriptor 3, which root opened.
    const limit = Number(b)
    const [, version] = a.split('/')
    plain(join(spool, 'staging'))
    plain(join(spool, 'staging', version))
    const input = fs.openSync(join(spool, a), untrusted)
    try {
      if (!fs.fstatSync(input).isFile()) throw refused('Not a regular file')
      const buffer = Buffer.alloc(1 << 20)
      let n: number
      let total = 0
      while ((n = fs.readSync(input, buffer, 0, buffer.length, null)) > 0) {
        total += n
        if (total > limit) throw refused('Larger than allowed')
        fs.writeSync(3, buffer, 0, n)
      }
    } finally {
      fs.closeSync(input)
    }
    return
  }
  if (op === 'reject') {
    plain(inbox)
    const rejected = join(spool, 'rejected')
    if (!fs.existsSync(rejected)) fs.mkdirSync(rejected, { mode: 0o700 })
    plain(rejected)
    return fs.renameSync(
      join(inbox, a),
      join(rejected, Date.now() + '-' + a.replace(/[^A-Za-z0-9._-]/g, '_')),
    )
  }
  if (op === 'clean') {
    // The request, then the files of its version folder one by one: nothing is removed recursively.
    plain(inbox)
    fs.rmSync(join(inbox, a), { force: true })
    const folder = join(spool, 'staging', b || 'none')
    if (b && fs.existsSync(folder)) {
      plain(join(spool, 'staging'))
      plain(folder)
      for (const f of fs.readdirSync(folder)) fs.unlinkSync(join(folder, f))
      fs.rmdirSync(folder)
    }
    return
  }
  throw new Error('unknown helper operation')
}

// A regular file of the spool copied, by the helper, into a private file of root's: the descriptor is root's, the path is root's,
// and the bytes are hashed from the copy after the helper has gone. Returns that digest.
function copyOut(paths: Paths, relative: string, to: string, limit: number) {
  const output = fs.openSync(to, 'wx', 0o600)
  try {
    helper(paths, ['copy', relative, String(limit)], output)
    fs.fsyncSync(output)
  } finally {
    fs.closeSync(output)
  }
  const s = fs.lstatSync(to)
  if (!s.isFile() || s.size > limit) return refuse('path', 'Not a regular file of a sensible size')
  const hash = createHash('sha256')
  const input = fs.openSync(to, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const buffer = Buffer.alloc(1 << 20)
    let n: number
    while ((n = fs.readSync(input, buffer, 0, buffer.length, null)) > 0)
      hash.update(buffer.subarray(0, n))
  } finally {
    fs.closeSync(input)
  }
  return hash.digest('hex')
}

function writeOutcome(paths: Paths, outcome: Record<string, unknown>) {
  fs.mkdirSync(paths.state, { recursive: true, mode: 0o755 })
  const file = join(paths.state, 'last-upgrade.json')
  const temp = file + '.' + randomUUID()
  fs.writeFileSync(temp, JSON.stringify({ schema: outcomeSchema, ...outcome }) + '\n', {
    mode: 0o644,
    flag: 'wx',
  })
  fs.renameSync(temp, file)
  // What has finished, newest first, for the console's list. The last outcome above is what counts: a history that cannot be
  // read or written stops nothing.
  if (outcome.state === 'installing') return
  try {
    const history = join(paths.state, 'upgrade-history.json')
    let earlier: unknown[] = []
    try {
      const read = JSON.parse(fs.readFileSync(history, 'utf8'))
      if (Array.isArray(read)) earlier = read
    } catch {}
    const next = history + '.' + randomUUID()
    fs.writeFileSync(next, JSON.stringify([outcome, ...earlier].slice(0, historyKept)) + '\n', { mode: 0o644, flag: 'wx' })
    fs.renameSync(next, history)
  } catch (error) {
    console.error('The upgrade history was not written: ' + (error as Error).message)
  }
}
const historyKept = 20

// The trust key is a root-owned file nobody else can change: otherwise the check proves nothing.
function trustKey(paths: Paths) {
  let s: fs.Stats
  try {
    s = fs.lstatSync(paths.trust)
  } catch {
    return undefined
  }
  if (!s.isFile() || s.uid !== (paths.rootUid ?? 0) || (s.mode & 0o022) !== 0)
    return refuse('trust', 'The trust key is not a root-owned file only root can change')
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
  const at = () => now().toISOString()
  let request: Request | undefined
  let temp: string | undefined
  const reject = (code: string, message: string): Result => {
    try {
      helper(paths, ['reject', file])
    } catch {
      try {
        helper(paths, ['clean', file, ''])
      } catch {}
    }
    writeOutcome(paths, {
      state: 'rejected',
      code,
      message,
      version: request?.version ?? null,
      at: at(),
    })
    return { state: 'rejected', code, version: request?.version }
  }
  try {
    request = parseRequest(helper(paths, ['read-request', file]) as string)
    const running = paths.running()
    if (!newer(request.version, running))
      return reject('not_newer', 'Version ' + request.version + ' is not newer than ' + running)
    fs.mkdirSync(paths.scratch, { recursive: true, mode: 0o700 })
    temp = fs.mkdtempSync(join(paths.scratch, 'apply-'))
    const archive = join(temp, 'archive')
    // Everything below reads the copy, so what was checked is what is installed.
    if (copyOut(paths, request.archive, archive, 2 * 1024 ** 3) !== request.sha256)
      return reject('digest', 'The archive does not match its digest')
    const key = trustKey(paths)
    let signed = false
    if (key) {
      if (!request.signature)
        return reject('unsigned', 'The release has no signature and a trust key is installed')
      const sig = join(temp, 'signature')
      copyOut(paths, request.signature, sig, 4096)
      const name = request.archive.split('/').pop()!
      const ok = verify(
        null,
        Buffer.from(signedMessage(name, request.version, request.commit, request.sha256)),
        key,
        Buffer.from(fs.readFileSync(sig, 'utf8').trim(), 'base64'),
      )
      if (!ok) return reject('signature', 'The signature does not verify against the trust key')
      signed = true
    } else if (!unsignedAllowed(paths)) {
      return reject(
        'no_trust_key',
        'No release trust key is installed, and unsigned upgrades are not allowed',
      )
    }
    writeOutcome(paths, {
      state: 'installing',
      version: request.version,
      from: running,
      signed,
      at: at(),
    })
    // The request and its staging are cleared before the installer runs, while this release's own files are certain to exist: the
    // archive is already a private copy, and a failed install is recorded below, so nothing is left to run again.
    // The request is claimed first: if it cannot be cleared, nothing is installed, so a failed claim can never leave an
    // install that already ran queued to run again.
    try {
      helper(paths, ['clean', file, request.version])
    } catch {
      return reject(
        'claim',
        'The request could not be cleared from the spool, so nothing was installed',
      )
    }
    const run = spawnSync(
      paths.installer,
      ['--install', archive, request.sha256, request.version, request.commit],
      { encoding: 'utf8', timeout: 30 * 60_000 },
    )
    if (run.status === 0) {
      writeOutcome(paths, {
        state: 'installed',
        version: request.version,
        from: running,
        signed,
        at: at(),
      })
      return { state: 'installed', version: request.version }
    }
    // upgrade.sh rolls back by its own journal when the candidate fails its checks; what it says last is kept for the owner.
    const tail = String(run.stderr || run.stdout || '')
      .trim()
      .split('\n')
      .slice(-3)
      .join(' | ')
      .slice(0, 300)
    writeOutcome(paths, {
      state: 'failed',
      code: 'installer',
      status: run.status,
      message: tail,
      version: request.version,
      from: running,
      signed,
      at: at(),
    })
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
  return helper(paths, ['list'])
    .split('\n')
    .filter(Boolean)
    .map((f) => apply(paths, f))
}

if (process.argv[2] === '--helper') {
  try {
    helperMain(process.argv[3], process.argv.slice(4))
  } catch (e) {
    console.error(String((e as Error).message))
    const code = (e as { code?: number | string }).code
    process.exit(code === 3 || code === 'ELOOP' || code === 'ENOTDIR' ? 3 : 1)
  }
} else if (
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].split('/').pop()!) &&
  process.argv[2] !== '--test'
) {
  const results = applyAll(realPaths())
  for (const r of results) console.log(JSON.stringify(r))
  process.exit(results.some((r) => r.state === 'failed') ? 1 : 0)
}

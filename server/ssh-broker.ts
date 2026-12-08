// Short-lived SSH access on test hosts: a requester names a target and a purpose, the owner approves that exact request
// with a passkey, a keeper on the host makes a fresh user, and one certificate for that user alone is issued once.
// This module is the broker's half. It holds the signing keys, the requests and the leases; it never reaches a host.
// The keeper only calls out: it reads a signed, complete list of the leases it should hold and reports what it did.
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  type KeyObject,
} from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { Refusal } from './refusal.ts'
import { SshError, authorityLine, forcedCommand, publicKey, sources as checkSources, userCertificate } from './ssh-certificate.ts'

type Row = Record<string, any>
type Principal = { tenant: string; role: string; member?: string | null }

// Closed set of codes. Callers and contract cases compare the code, never the text.
const refusals = {
  ssh_grant_unbound: [403, 'SSH access needs a grant bound to an enrolled host'],
  ssh_host_unavailable: [503, 'The host is not taking leases now'],
  ssh_host_not_ready: [409, 'The host has not made the user yet'],
  ssh_lease_invalid: [409, 'This lease cannot be used that way'],
  ssh_lease_ended: [410, 'The lease has ended'],
  ssh_request_changed_under_key: [409, 'That idempotency key was used for a different request'],
  ssh_requests_open_limit: [429, 'Too many open requests for this grant'],
  ssh_passkey_required: [403, 'Enroll a passkey before approving SSH access'],
  ssh_cleanup_unverified: [409, 'The keeper has not reported a verified cleanup of this lease'],
  ssh_sequence_exhausted: [409, 'The list numbers of this target are used up; the owner must replace its list key'],
  ssh_request_changed: [409, 'The request changed since it was shown'],
  ssh_request_denied: [403, 'The request was denied'],
  ssh_request_expired: [410, 'The request expired'],
  ssh_request_not_approved: [409, 'The request is not approved'],
  ssh_target_changed: [409, 'The target changed since the request was made'],
  ssh_target_invalid: [422, 'The target is not valid'],
  ssh_public_key_invalid: [422, 'Expected one ssh-ed25519 public key'],
  ssh_lifetime_invalid: [422, 'The lifetime is outside what is allowed'],
} as const
type Code = keyof typeof refusals
function refuse(code: Code): never {
  throw new Refusal(refusals[code][0], refusals[code][1], code)
}
const missing = (): never => {
  throw new Refusal(404, 'Not found')
}

// Times, in seconds unless a name says otherwise.
const DECIDE = 600_000 // a request nobody decided on expires after this many milliseconds
const READY = 120_000 // not ready this long after approval: failed
const POLL = 60_000 // a keeper that has not polled this long is not available
const OPEN_LIMIT = 3
// A lease must outlast its creation window (READY) with room to issue (the certificate's own minimum is 60 s).
const LEASE_MIN = 300
const LIVE = ['approved', 'creating', 'ready', 'issued']
// A lease may be on the host only if the keeper was told of it, in a signed list it fetched (`announced`). One that was
// approved and ended before that left nothing to remove, and the broker closes it itself. One that was announced stays
// possibly present until the keeper reports it removed with every count zero (`cleanup_verified`): ending, failed,
// expired and unclean leases included. A later report of uncleanness or of an incomplete removal takes the evidence back.
const UNDRAINED = `announced=1 AND cleanup_verified=0 AND state NOT IN ('requested','denied','cleared')`
// What a host's capacity counts: leases being made or in use, and announced leases whose removal is not yet verified.
const OCCUPYING = `(state IN ('approved','creating','ready','issued') OR (announced=1 AND cleanup_verified=0 AND state IN ('ending','failed','expired','unclean')))`
const OPEN = ['requested', 'approved', 'creating', 'ready']
const ENDABLE = ['approved', 'creating', 'ready', 'issued']
const SNAPSHOT = 'OpenPassword.ssh.snapshot.1\n'
// When a lease ends, in milliseconds: its end at approval, or an earlier one the owner asked for since.
const ENDS = 'MIN(lease_end,COALESCE(desired_end,lease_end))'
const ends = (q: Record<string, any>) => Math.min(Number(q.lease_end), Number(q.desired_end ?? q.lease_end))
// Gate targets: a gate host runs a whole `npm ci` and `make
// acceptance` per lease, so its leases may last three hours and get a gate's disk quota; any other target keeps one hour
// and the keeper's former quota. Only a gate target can carry a standing daily allowance.
const LEASE_CAP = { gate: 3 * 3600, other: 3600 }
const GiB = 1024 ** 3
const QUOTA = { gate: { bytes: 12 * GiB, files: 1_500_000 }, other: { bytes: GiB, files: 100_000 } }
// The bounds a target's quota may be set within; the keeper refuses a list that asks for more.
const QUOTA_BYTES = { min: GiB / 4, max: 64 * GiB }
const QUOTA_FILES = { min: 10_000, max: 10_000_000 }
const ALLOWANCE_MAX = 50
const leaseCap = (t: { gate?: unknown }) => (t.gate ? LEASE_CAP.gate : LEASE_CAP.other)
// The quota fixed in a request's intent; a request made before quotas were per target has the former one.
const quotaOf = (intent: { quota?: { bytes: number; files: number } }) => intent.quota ?? QUOTA.other

const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, x[k]]),
        )
      : x,
  )
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex')
const iso = (n: number) => new Date(n).toISOString()
const alphabet = 'abcdefghijklmnopqrstuvwxyz234567'
// `op-` and twelve letters of base32: 60 random bits, never reused (the column is unique).
function leaseUser() {
  const bytes = randomBytes(8)
  let bits = 0n
  for (const b of bytes) bits = (bits << 8n) | BigInt(b)
  let name = ''
  for (let i = 0; i < 12; i++) name += alphabet[Number((bits >> BigInt(59 - 5 * i)) & 31n)]
  return 'op-' + name
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const targetFields = {
  // The purpose name a requester may ask for instead of the id, such as deploy-profrod-site; never an id itself.
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .refine((name) => !UUID.test(name), 'A target name is not a UUID'),
  keeper_host: z.string().uuid(),
  sources: z.array(z.string().max(64)).min(1).max(4),
  grants: z.array(z.string().uuid()).max(100).default([]),
  login_max: z.number().int().min(60).max(3600).default(3600),
  // Unset: the cap for the kind of target. A gate target may lease for at most three hours, any other for one.
  lease_max: z.number().int().min(LEASE_MIN).max(LEASE_CAP.gate).optional(),
  capacity: z.number().int().min(1).max(8).default(8),
  gate: z.boolean().default(false),
  // Unset: the quota for the kind of target. The canary of a real gate sets the final numbers.
  quota_bytes: z.number().int().min(QUOTA_BYTES.min).max(QUOTA_BYTES.max).optional(),
  quota_files: z.number().int().min(QUOTA_FILES.min).max(QUOTA_FILES.max).optional(),
  // A deploy target: the one command its certificates allow (a root-owned wrapper on the host), and the host group the
  // keeper adds its lease users to, which the host's sudo rule names. A group is always an op-deploy-* group, so a
  // target can never put a lease user in wheel, sudo or admin, and it needs a command, so the group's rights are
  // reached only through that command.
  command: z.string().max(201).optional(),
  host_group: z.string().regex(/^op-deploy-[a-z0-9-]{1,22}$/).optional(),
}
const targetInput = z
  .object(targetFields)
  .strict()
  .transform((b) => {
    const kind = b.gate ? 'gate' : 'other'
    return {
      ...b,
      lease_max: b.lease_max ?? LEASE_CAP[kind],
      quota_bytes: b.quota_bytes ?? QUOTA[kind].bytes,
      quota_files: b.quota_files ?? QUOTA[kind].files,
    }
  })
const allowanceInput = z
  .object({ grant_id: z.string().uuid(), daily: z.number().int().min(1).max(ALLOWANCE_MAX) })
  .strict()
// A target is asked for by its id or by its name, one of the two.
const requestInput = z
  .object({
    target_id: z.string().uuid().optional(),
    target: z.string().trim().min(1).max(100).optional(),
    public_key: z.string().max(200),
    purpose: z.string().trim().min(1).max(200),
    lease_seconds: z.number().int().default(3600),
    login_seconds: z.number().int().default(900),
    idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{16,100}$/),
  })
  .strict()
  .refine((b) => (b.target_id === undefined) !== (b.target === undefined), 'Give target_id or target, not both')
const decision = z
  .object({
    decision: z.enum(['approve', 'deny']),
    shown_request_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
const report = z
  .object({
    lease_id: z.string().uuid(),
    state: z.enum(['ready', 'removed', 'failed', 'unclean', 'enforced']),
    counts: z.record(z.string().max(40), z.number().int().min(0).max(1_000_000_000)).default({}),
    // With `enforced`: the end, in seconds, that the keeper now enforces or enforces earlier than.
    end: z.number().int().positive().optional(),
    // With `removed`: the host restarted, which ends every lease before its time; and the boot that removed it.
    reason: z.literal('host_restarted').optional(),
    boot: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(),
  })
  .strict()
  .refine((b) => (b.state === 'enforced') === (b.end !== undefined), { path: ['end'] })
  .refine((b) => b.reason === undefined || b.state === 'removed', { path: ['reason'] })
  .refine((b) => (b.reason === undefined) === (b.boot === undefined), { path: ['boot'] })
// What a keeper must have searched for and found none of before a lease counts as gone.
const evidence = ['accounts', 'processes', 'files', 'groups', 'ids']
// The highest list number either side uses: the broker gives none above it, and takes any it gave back as `seen`.
const SEQUENCE_MAX = 4503599627370496
const polled = z.object({ seen: z.number().int().min(0).max(SEQUENCE_MAX).optional() }).strict()
const uuid = z.string().uuid()

export type SshBrokerDeps = {
  session: (r: FastifyRequest) => Principal
  grant: (r: FastifyRequest) => Row
  identity: (r: FastifyRequest) => Row | undefined
  event: (tenant: string, action: string, id: string) => void
  seal: (value: unknown, context: string) => string
  open: (value: string, context: string) => any
  // Whether the grant's issuer may still use it (a member can be removed after asking).
  issuer?: (g: Row) => boolean
  now?: () => number
}

export function sshBroker(api: FastifyInstance, db: DatabaseSync, deps: SshBrokerDeps) {
  const { session, grant, identity, event, seal, open } = deps
  const now = deps.now ?? Date.now
  db.exec(`CREATE TABLE IF NOT EXISTS ssh_targets(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,name TEXT NOT NULL,
      keeper TEXT NOT NULL UNIQUE,sources TEXT NOT NULL,grants TEXT NOT NULL,login_max INTEGER NOT NULL,
      lease_max INTEGER NOT NULL,capacity INTEGER NOT NULL,revision INTEGER NOT NULL,active INTEGER NOT NULL,
      serial INTEGER NOT NULL,seq INTEGER NOT NULL,polled INTEGER NOT NULL,keys TEXT NOT NULL,UNIQUE(tenant,name));
    CREATE TABLE IF NOT EXISTS ssh_requests(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,grant_id TEXT NOT NULL,
      host TEXT NOT NULL,target TEXT NOT NULL,revision INTEGER NOT NULL,idem TEXT NOT NULL,idem_hash TEXT NOT NULL,
      intent TEXT NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,user_name TEXT NOT NULL UNIQUE,
      created INTEGER NOT NULL,decide_by INTEGER NOT NULL,approved_at INTEGER,ready_by INTEGER,lease_end INTEGER,
      serial INTEGER,certificate TEXT,issued_at INTEGER,ended_at INTEGER,removed_at INTEGER,counts TEXT,cleanup_verified INTEGER NOT NULL DEFAULT 0,announced INTEGER NOT NULL DEFAULT 0,desired_end INTEGER,acked_end INTEGER,boot_id TEXT,
      UNIQUE(grant_id,idem));
    CREATE INDEX IF NOT EXISTS ssh_requests_target ON ssh_requests(target,state);
    CREATE TABLE IF NOT EXISTS ssh_allowances(target TEXT NOT NULL,grant_id TEXT NOT NULL,tenant TEXT NOT NULL,
      daily INTEGER NOT NULL,set_at INTEGER NOT NULL,PRIMARY KEY(target,grant_id));
    CREATE TABLE IF NOT EXISTS ssh_allowance_usage(target TEXT NOT NULL,grant_id TEXT NOT NULL,day TEXT NOT NULL,
      used INTEGER NOT NULL,PRIMARY KEY(target,grant_id,day));`)
  if (!(db.prepare('PRAGMA table_info(ssh_requests)').all() as Row[]).some((c) => c.name === 'cleanup_verified'))
    db.exec('ALTER TABLE ssh_requests ADD COLUMN cleanup_verified INTEGER NOT NULL DEFAULT 0')
  // This broker is unreleased, so the columns above are added only to a database made by an earlier build of it. Such a
  // database should be empty or drained; if it is not, every lease that was ever approved is taken to be possibly on its
  // host (announced), so that nothing is closed without the keeper's word.
  if (!(db.prepare('PRAGMA table_info(ssh_requests)').all() as Row[]).some((c) => c.name === 'announced')) {
    db.exec('ALTER TABLE ssh_requests ADD COLUMN announced INTEGER NOT NULL DEFAULT 0')
    db.exec('UPDATE ssh_requests SET announced=1 WHERE approved_at IS NOT NULL')
  }
  // `standing`: approved by a standing allowance rather than by a tap.
  for (const [column, kind] of [['desired_end', 'INTEGER'], ['acked_end', 'INTEGER'], ['boot_id', 'TEXT'], ['standing', 'INTEGER NOT NULL DEFAULT 0']])
    if (!(db.prepare('PRAGMA table_info(ssh_requests)').all() as Row[]).some((c) => c.name === column))
      db.exec('ALTER TABLE ssh_requests ADD COLUMN ' + column + ' ' + kind)
  // A target made before gate targets existed is an ordinary one with the former quota. Its lease_max stays as set, and
  // its requests are held to the one-hour cap all the same (see the request route).
  for (const [column, kind] of [
    ['gate', 'INTEGER NOT NULL DEFAULT 0'],
    ['quota_bytes', 'INTEGER NOT NULL DEFAULT ' + QUOTA.other.bytes],
    ['quota_files', 'INTEGER NOT NULL DEFAULT ' + QUOTA.other.files],
    ['command', 'TEXT'],
    ['host_group', 'TEXT'],
  ])
    if (!(db.prepare('PRAGMA table_info(ssh_targets)').all() as Row[]).some((c) => c.name === column))
      db.exec('ALTER TABLE ssh_targets ADD COLUMN ' + column + ' ' + kind)
  const get = (sql: string, ...p: (string | number)[]) => db.prepare(sql).get(...p) as Row | undefined
  const all = (sql: string, ...p: (string | number)[]) => db.prepare(sql).all(...p) as Row[]
  const run = (sql: string, ...p: (string | number | null)[]) => db.prepare(sql).run(...p)
  function tx<T>(fn: () => T) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      db.exec('COMMIT')
      return value
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  const keyOf = (target: Row, kind: 'certificate' | 'snapshot'): KeyObject =>
    createPrivateKey({
      key: Buffer.from(open(String(target.keys), 'ssh-target/' + target.id)[kind], 'base64'),
      format: 'der',
      type: 'pkcs8',
    })
  const pkcs8 = (key: KeyObject) => (key.export({ format: 'der', type: 'pkcs8' }) as Buffer).toString('base64')
  const publicView = (t: Row) => {
    const certificate = keyOf(t, 'certificate'),
      snapshot = keyOf(t, 'snapshot')
    const x = String(createPublicKey(snapshot).export({ format: 'jwk' }).x)
    return {
      id: t.id,
      name: t.name,
      keeper_host: t.keeper,
      sources: JSON.parse(t.sources),
      grants: JSON.parse(t.grants),
      login_max: t.login_max,
      lease_max: t.lease_max,
      capacity: t.capacity,
      gate: !!t.gate,
      quota_bytes: t.quota_bytes,
      quota_files: t.quota_files,
      command: t.command ?? null,
      host_group: t.host_group ?? null,
      // Standing allowances, each with what it has used today (UTC).
      allowances: all('SELECT grant_id,daily FROM ssh_allowances WHERE target=? ORDER BY grant_id', t.id).map((a) => ({
        grant_id: a.grant_id,
        daily: a.daily,
        used_today: usedToday(String(t.id), String(a.grant_id)),
      })),
      revision: t.revision,
      active: !!t.active,
      authority: authorityLine(certificate),
      snapshot_key: x,
      snapshot_key_sha256: sha256(x),
      keeper_polled_at: t.polled ? iso(t.polled) : null,
    }
  }
  const today = () => iso(now()).slice(0, 10)
  const usedToday = (target: string, grantId: string) =>
    Number(get('SELECT used FROM ssh_allowance_usage WHERE target=? AND grant_id=? AND day=?', target, grantId, today())?.used ?? 0)
  function ownerOnly(r: FastifyRequest) {
    const s = session(r)
    if (s.role !== 'owner') throw new Refusal(403, 'Owner required')
    return s
  }
  const paused = (tenant: string) => !!get('SELECT 1 FROM stops WHERE tenant=? AND paused=1', tenant)
  const hasPasskey = () => !!get("SELECT 1 FROM passkeys WHERE profile='owner'")
  // Time passing decides some states. They are applied before any request is answered, so no timer is needed.
  function sweep() {
    const t = now()
    // Nobody decided in time. Withdrawal by the requester ends the same way but is recorded as its own event.
    for (const q of all("SELECT id,tenant FROM ssh_requests WHERE state='requested' AND decide_by<=?", t)) {
      run("UPDATE ssh_requests SET state='expired',ended_at=? WHERE id=?", t, q.id)
      event(String(q.tenant), 'SSH request expired undecided', String(q.id))
    }
    run("UPDATE ssh_requests SET state='failed',ended_at=? WHERE state IN ('approved','creating') AND ready_by<=?", t, t)
    run(`UPDATE ssh_requests SET state='expired',ended_at=? WHERE state IN ('ready','issued') AND ${ENDS}<=?`, t, t)
    // Shortened to a time now past before the host was ever told of it: nothing can be there.
    run(`UPDATE ssh_requests SET state='removed',ended_at=?,removed_at=? WHERE state='approved' AND announced=0 AND ${ENDS}<=?`, t, t, t)
  }
  function authorized(q: Row) {
    const g = get('SELECT * FROM grants WHERE id=? AND tenant=? AND active=1 AND expires>?', q.grant_id, q.tenant, now())
    const link = get('SELECT host FROM host_grants WHERE grant_id=?', q.grant_id)
    const host = get('SELECT 1 FROM cli_hosts WHERE id=? AND tenant=? AND revoked=0 AND pub IS NOT NULL', q.host, q.tenant)
    // Still the grant that asked, still bound to the host that asked, which is still enrolled.
    if (!g || !link || link.host !== q.host || !host || (deps.issuer && !deps.issuer(g))) refuse('ssh_grant_unbound')
    if (paused(q.tenant)) throw new Refusal(403, 'Access is paused')
  }
  function admit(t: Row) {
    if (!t.polled || t.polled < now() - POLL) refuse('ssh_host_unavailable')
    const count = (where: string) =>
      Number(get(`SELECT count(*) AS n FROM ssh_requests WHERE target=? AND ${where}`, t.id)!.n)
    // Three separate limits: places on the host (accounts that may still be there count), leases being made at once
    // (at most four), and unclean leases the owner has not cleared (at most two, so the third stops new leases).
    if (count(OCCUPYING) >= t.capacity || count("state IN ('approved','creating')") >= 4 || count("state='unclean'") >= 3)
      refuse('ssh_host_unavailable')
  }
  // A lease the keeper has not been told of, made against a target that has since changed, cannot be on the host and
  // must not be made under the new terms: it is closed, and the audit trail says why.
  function closeStale(target: string, current?: number) {
    const t = now()
    const stale = all(
      `SELECT id,tenant FROM ssh_requests WHERE target=? AND announced=0 AND state IN ('approved','creating')${current === undefined ? '' : ' AND revision<>?'}`,
      target,
      ...(current === undefined ? [] : [current]),
    )
    for (const q of stale) {
      run("UPDATE ssh_requests SET state='removed',ended_at=?,removed_at=? WHERE id=?", t, t, q.id)
      event(String(q.tenant), 'SSH lease closed before it was made: the target changed', String(q.id))
    }
  }
  function endAll(where: string, ...p: (string | number)[]) {
    // Leaving the wanted set is what makes the keeper remove a lease. A lease the keeper was never told of cannot be on
    // the host: the broker closes it, and nothing waits for a report.
    const t = now()
    run(`UPDATE ssh_requests SET state='removed',ended_at=?,removed_at=? WHERE state IN ('approved','creating') AND announced=0 AND ${where}`, t, t, ...p)
    run(
      `UPDATE ssh_requests SET state='ending',ended_at=? WHERE state IN ('approved','creating','ready','issued') AND ${where}`,
      t,
      ...p,
    )
  }
  function convert<T>(fn: () => T): T {
    try {
      return fn()
    } catch (e) {
      if (e instanceof SshError)
        return refuse(
          e.code === 'ssh_public_key_invalid'
            ? 'ssh_public_key_invalid'
            : e.code === 'ssh_lifetime_invalid'
              ? 'ssh_lifetime_invalid'
              : 'ssh_target_invalid',
        )
      throw e
    }
  }

  // ---- Owner: targets -------------------------------------------------------------------------------------------
  function checkTarget(s: Principal, b: z.output<typeof targetInput>, own?: string) {
    const keeper = get(
      'SELECT id FROM cli_hosts WHERE id=? AND tenant=? AND revoked=0 AND pub IS NOT NULL',
      b.keeper_host,
      s.tenant,
    )
    const taken = get('SELECT id FROM ssh_targets WHERE keeper=?', b.keeper_host)
    if (!keeper || (taken && taken.id !== own) || b.login_max > b.lease_max || b.lease_max > leaseCap(b))
      refuse('ssh_target_invalid')
    convert(() => checkSources(b.sources))
    if (b.command !== undefined) convert(() => forcedCommand(b.command!))
    if ((b.host_group !== undefined && b.command === undefined) || (b.command !== undefined && b.gate))
      refuse('ssh_target_invalid')
    const clash = get('SELECT id FROM ssh_targets WHERE tenant=? AND name=?', s.tenant, b.name)
    if (clash && clash.id !== own) refuse('ssh_target_invalid')
  }
  api.get('/admin/ssh/targets', async (r) => {
    const s = ownerOnly(r)
    return { targets: all('SELECT * FROM ssh_targets WHERE tenant=? ORDER BY name', s.tenant).map(publicView) }
  })
  api.post('/admin/ssh/targets', async (r) => {
    const s = ownerOnly(r),
      b = targetInput.parse(r.body)
    checkTarget(s, b)
    const id = randomUUID()
    const keys = {
      certificate: pkcs8(generateKeyPairSync('ed25519').privateKey),
      snapshot: pkcs8(generateKeyPairSync('ed25519').privateKey),
    }
    run(
      `INSERT INTO ssh_targets(id,tenant,name,keeper,sources,grants,login_max,lease_max,capacity,revision,active,serial,seq,
        polled,keys,gate,quota_bytes,quota_files,command,host_group) VALUES(?,?,?,?,?,?,?,?,?,1,1,0,0,0,?,?,?,?,?,?)`,
      id,
      s.tenant,
      b.name,
      b.keeper_host,
      JSON.stringify(b.sources),
      JSON.stringify(b.grants),
      b.login_max,
      b.lease_max,
      b.capacity,
      seal(keys, 'ssh-target/' + id),
      b.gate ? 1 : 0,
      b.quota_bytes,
      b.quota_files,
      b.command ?? null,
      b.host_group ?? null,
    )
    event(s.tenant, 'SSH target created', id)
    return publicView(get('SELECT * FROM ssh_targets WHERE id=?', id)!)
  })
  api.post('/admin/ssh/targets/:id', async (r) => {
    const s = ownerOnly(r),
      id = uuid.parse((r.params as { id: string }).id),
      b = targetInput.parse(r.body)
    const t = get('SELECT * FROM ssh_targets WHERE id=? AND tenant=?', id, s.tenant) ?? missing()
    checkTarget(s, b, id)
    // Any change raises the revision, so a request made against the old one cannot be issued.
    tx(() => {
      // While leases are still on the host, the host, the source prefixes and the grants stay as they were, so that no
      // live lease moves to another host or continues under other terms. End the leases and wait for their removal
      // first. Names and limits may change; a retired target stays retired until it has drained.
      const same = (a: unknown, c: unknown) => JSON.stringify([...(a as string[])].sort()) === JSON.stringify([...(c as string[])].sort())
      if (
        get(`SELECT 1 FROM ssh_requests WHERE target=? AND ${UNDRAINED}`, id) &&
        (!t.active ||
          t.keeper !== b.keeper_host ||
          !same(JSON.parse(t.sources), b.sources) ||
          !same(JSON.parse(t.grants), b.grants) ||
          // A live lease keeps the command and group it was approved with.
          (t.command ?? undefined) !== b.command ||
          (t.host_group ?? undefined) !== b.host_group)
      )
        refuse('ssh_target_changed')
      run(
        'UPDATE ssh_targets SET name=?,keeper=?,sources=?,grants=?,login_max=?,lease_max=?,capacity=?,gate=?,quota_bytes=?,quota_files=?,command=?,host_group=?,revision=revision+1,active=1 WHERE id=?',
        b.name,
        b.keeper_host,
        JSON.stringify(b.sources),
        JSON.stringify(b.grants),
        b.login_max,
        b.lease_max,
        b.capacity,
        b.gate ? 1 : 0,
        b.quota_bytes,
        b.quota_files,
        b.command ?? null,
        b.host_group ?? null,
        id,
      )
      // An allowance lives only on a gate target, and only for a grant the target still lists. It was approved for the
      // terms its leases run under, so a change to the host, the source prefixes, the lease length or the quota drops it
      // too, and the owner sets it again for the new terms.
      const terms =
        t.keeper !== b.keeper_host ||
        !same(JSON.parse(t.sources), b.sources) ||
        t.lease_max !== b.lease_max ||
        t.quota_bytes !== b.quota_bytes ||
        t.quota_files !== b.quota_files
      for (const a of all('SELECT grant_id FROM ssh_allowances WHERE target=?', id))
        if (terms || !b.gate || !b.grants.includes(String(a.grant_id))) {
          run('DELETE FROM ssh_allowances WHERE target=? AND grant_id=?', id, a.grant_id)
          event(s.tenant, 'SSH standing allowance removed', id)
        }
      run("UPDATE ssh_requests SET state='denied',ended_at=? WHERE target=? AND state='requested'", now(), id)
      // Whatever was approved against the old terms and not yet announced is closed at once, not carried into the new.
      closeStale(id)
    })
    event(s.tenant, 'SSH target changed', id)
    return publicView(get('SELECT * FROM ssh_targets WHERE id=?', t.id)!)
  })
  // A new key for the target's lists, and the count started again. Lists signed with the old key are refused by a host
  // that pins the new one, so nothing old is read again. The owner pins the new key on the host.
  api.post('/admin/ssh/targets/:id/list-key', async (r) => {
    const s = ownerOnly(r),
      id = uuid.parse((r.params as { id: string }).id)
    return tx(() => {
      const t = get('SELECT * FROM ssh_targets WHERE id=? AND tenant=?', id, s.tenant) ?? missing()
      const keys = open(String(t.keys), 'ssh-target/' + id)
      keys.snapshot = pkcs8(generateKeyPairSync('ed25519').privateKey)
      run('UPDATE ssh_targets SET keys=?,seq=0 WHERE id=?', seal(keys, 'ssh-target/' + id), id)
      event(s.tenant, 'SSH list key replaced', id)
      return publicView(get('SELECT * FROM ssh_targets WHERE id=?', id)!)
    })
  })
  api.delete('/admin/ssh/targets/:id', async (r) => {
    const s = ownerOnly(r),
      id = uuid.parse((r.params as { id: string }).id)
    get('SELECT id FROM ssh_targets WHERE id=? AND tenant=?', id, s.tenant) ?? missing()
    tx(() => {
      run('UPDATE ssh_targets SET active=0,revision=revision+1 WHERE id=?', id)
      run('DELETE FROM ssh_allowances WHERE target=?', id)
      run("UPDATE ssh_requests SET state='denied',ended_at=? WHERE target=? AND state='requested'", now(), id)
      endAll('target=?', id)
    })
    event(s.tenant, 'SSH target retired', id)
    return { ok: true }
  })
  // A standing daily allowance for one agent access on one gate target: up to `daily` leases a day (UTC) are approved
  // without a tap, each logged as consumed; past it, every lease needs a tap again. Setting or raising it needs a passkey,
  // and the console's approval step asks for it as for every owner change.
  api.post('/admin/ssh/targets/:id/allowances', async (r) => {
    const s = ownerOnly(r),
      id = uuid.parse((r.params as { id: string }).id),
      b = allowanceInput.parse(r.body)
    if (!hasPasskey()) refuse('ssh_passkey_required')
    return tx(() => {
      const t = get('SELECT * FROM ssh_targets WHERE id=? AND tenant=?', id, s.tenant) ?? missing()
      if (!t.active || !t.gate || !JSON.parse(t.grants).includes(b.grant_id)) refuse('ssh_target_invalid')
      run(
        'INSERT INTO ssh_allowances VALUES(?,?,?,?,?) ON CONFLICT(target,grant_id) DO UPDATE SET daily=excluded.daily,set_at=excluded.set_at',
        id,
        b.grant_id,
        s.tenant,
        b.daily,
        now(),
      )
      event(s.tenant, 'SSH standing allowance set', id)
      return publicView(get('SELECT * FROM ssh_targets WHERE id=?', id)!)
    })
  })
  api.delete('/admin/ssh/targets/:id/allowances/:grant', async (r) => {
    const s = ownerOnly(r),
      p = r.params as { id: string; grant: string },
      id = uuid.parse(p.id),
      grantId = uuid.parse(p.grant)
    return tx(() => {
      get('SELECT id FROM ssh_targets WHERE id=? AND tenant=?', id, s.tenant) ?? missing()
      if (!run('DELETE FROM ssh_allowances WHERE target=? AND grant_id=?', id, grantId).changes) missing()
      event(s.tenant, 'SSH standing allowance removed', id)
      return publicView(get('SELECT * FROM ssh_targets WHERE id=?', id)!)
    })
  })

  // ---- Approval -------------------------------------------------------------------------------------------------
  // The owner's tap and a standing allowance approve the same way. The caller holds the transaction.
  function approve(q: Row, t: Row | undefined, standing: boolean) {
    if (!t || !t.active || t.revision !== q.revision || !JSON.parse(t.grants).includes(q.grant_id))
      refuse('ssh_target_changed')
    // Who asked is checked again as well, and the pause: the grant may have been revoked or moved to another host while
    // the owner decided, and nothing is scheduled for a requester who no longer holds access.
    authorized(q)
    // The same limits as when the request was made, checked again now that the lease would begin: the host may have
    // stopped polling, filled up or become unclean while the owner decided.
    admit(t)
    const t0 = now(),
      intent = JSON.parse(q.intent)
    run(
      "UPDATE ssh_requests SET state='approved',approved_at=?,ready_by=?,lease_end=?,standing=? WHERE id=?",
      t0,
      t0 + READY,
      t0 + intent.lease_seconds * 1000,
      standing ? 1 : 0,
      q.id,
    )
    event(String(q.tenant), standing ? 'SSH standing approval consumed' : 'SSH request approved', String(q.id))
    return { id: String(q.id), state: 'approved', lease_end: iso(t0 + intent.lease_seconds * 1000) }
  }
  // Within the day's allowance, a request on a gate target is approved at once and the allowance used; past it, or with
  // no allowance, it waits for a tap.
  function standingApproval(q: Row, t: Row) {
    if (!t.gate) return
    const a = get('SELECT daily FROM ssh_allowances WHERE target=? AND grant_id=?', t.id, q.grant_id)
    if (!a || usedToday(String(t.id), String(q.grant_id)) >= Number(a.daily)) return
    run(
      'INSERT INTO ssh_allowance_usage VALUES(?,?,?,1) ON CONFLICT(target,grant_id,day) DO UPDATE SET used=used+1',
      t.id,
      q.grant_id,
      today(),
    )
    approve(q, t, true)
  }

  // ---- Owner: requests ------------------------------------------------------------------------------------------
  const view = (q: Row) => ({
    id: q.id,
    state: q.state,
    target_id: q.target,
    principal: q.user_name,
    intent: JSON.parse(q.intent),
    intent_sha256: q.digest,
    approve_by: iso(q.decide_by),
    lease_end: q.lease_end ? iso(q.lease_end) : null,
    // A shorter end the owner asked for is pending until the keeper confirms it enforces it.
    requested_end: q.desired_end && q.desired_end !== q.acked_end ? iso(q.desired_end) : null,
    enforced_end: q.lease_end ? iso(q.acked_end ?? q.lease_end) : null,
    removed_at: q.removed_at ? iso(q.removed_at) : null,
    // The boot the keeper reported when it removed the lease early.
    restart_boot: q.boot_id ?? null,
    counts: q.counts ? JSON.parse(q.counts) : null,
    approved_by: q.approved_at ? (q.standing ? 'standing_allowance' : 'owner') : null,
  })
  api.get('/admin/ssh/requests', async (r) => {
    const s = ownerOnly(r)
    sweep()
    return {
      requests: all('SELECT * FROM ssh_requests WHERE tenant=? ORDER BY created DESC LIMIT 200', s.tenant).map(view),
    }
  })
  api.get('/admin/ssh/requests/:id', async (r) => {
    const s = ownerOnly(r)
    sweep()
    return view(
      get('SELECT * FROM ssh_requests WHERE id=? AND tenant=?', uuid.parse((r.params as { id: string }).id), s.tenant) ??
        missing(),
    )
  })
  // The passkey proof binds this path and body, so it binds `shown_request_sha256`; the server then recomputes the
  // digest from what it stored and refuses a mismatch. The console renders only from the stored record.
  api.post('/admin/ssh/requests/:id', async (r) => {
    const s = ownerOnly(r),
      id = uuid.parse((r.params as { id: string }).id),
      b = decision.parse(r.body)
    if (!hasPasskey()) refuse('ssh_passkey_required')
    return tx(() => {
      sweep()
      const q = get('SELECT * FROM ssh_requests WHERE id=? AND tenant=?', id, s.tenant) ?? missing()
      if (q.state === 'expired') refuse('ssh_request_expired')
      if (q.state === 'denied') refuse('ssh_request_denied')
      if (q.state !== 'requested') refuse('ssh_lease_invalid')
      if (sha256(q.intent) !== q.digest || b.shown_request_sha256 !== q.digest) refuse('ssh_request_changed')
      const t = get('SELECT * FROM ssh_targets WHERE id=?', q.target)
      if (b.decision === 'deny') {
        run("UPDATE ssh_requests SET state='denied',ended_at=? WHERE id=?", now(), id)
        event(s.tenant, 'SSH request denied', id)
        return { id, state: 'denied' }
      }
      return approve(q, t, false)
    })
  })
  api.post('/admin/ssh/requests/:id/end', async (r) => {
    const s = ownerOnly(r),
      id = uuid.parse((r.params as { id: string }).id)
    return tx(() => {
      sweep()
      const q = get('SELECT * FROM ssh_requests WHERE id=? AND tenant=?', id, s.tenant) ?? missing()
      if (!ENDABLE.includes(q.state)) refuse('ssh_lease_ended')
      endAll('id=?', id)
      event(s.tenant, 'SSH lease ended by owner', id)
      return { id, state: String(get('SELECT state FROM ssh_requests WHERE id=?', id)!.state) }
    })
  })

  // A live lease is given an earlier end. The broker bounds new certificates by it at once; the host enforces it when the
  // keeper has read it, and confirms that. It only comes earlier: asking for the same end again does nothing.
  api.post('/admin/ssh/requests/:id/shorten', async (r) => {
    const s = ownerOnly(r),
      id = uuid.parse((r.params as { id: string }).id),
      b = z.object({ end: z.iso.datetime({ offset: true }) }).strict().parse(r.body)
    return tx(() => {
      sweep()
      const q = get('SELECT * FROM ssh_requests WHERE id=? AND tenant=?', id, s.tenant) ?? missing()
      if (!ENDABLE.includes(q.state)) refuse('ssh_lease_ended')
      const end = Math.floor(Date.parse(b.end) / 1000) * 1000
      if (end > ends(q) || end <= now()) refuse('ssh_lifetime_invalid')
      if (end < ends(q)) {
        run('UPDATE ssh_requests SET desired_end=? WHERE id=?', end, id)
        event(s.tenant, 'SSH lease shortened by owner', id)
      }
      return { id, state: q.state, requested_end: iso(end) }
    })
  })
  // The owner's recovery for an unclean lease: only after the keeper has reported it removed with every count zero.
  api.post('/admin/ssh/leases/:id/clear', async (r) => {
    const s = ownerOnly(r),
      id = uuid.parse((r.params as { id: string }).id)
    return tx(() => {
      const q = get('SELECT * FROM ssh_requests WHERE id=? AND tenant=?', id, s.tenant) ?? missing()
      if (q.state !== 'unclean') refuse('ssh_lease_invalid')
      if (!q.cleanup_verified) refuse('ssh_cleanup_unverified')
      run("UPDATE ssh_requests SET state='cleared' WHERE id=?", id)
      event(s.tenant, 'SSH unclean lease cleared by owner', id)
      return { id, state: 'cleared' }
    })
  })

  // ---- Requester ------------------------------------------------------------------------------------------------
  function bound(r: FastifyRequest) {
    const g = grant(r),
      link = get('SELECT host FROM host_grants WHERE grant_id=?', g.id)
    if (!link) refuse('ssh_grant_unbound')
    return { g, host: String(link!.host) }
  }
  function mine(id: string, g: Row, host: string) {
    return get('SELECT * FROM ssh_requests WHERE id=? AND tenant=? AND grant_id=? AND host=?', id, g.tenant, g.id, host)
  }
  const reveal = (q: Row, t: Row | undefined, g: Row) => {
    const live =
      q.state === 'issued' &&
      !!q.certificate &&
      ends(q) > now() &&
      !!t &&
      !!t.active &&
      t.revision === q.revision &&
      !paused(q.tenant) &&
      JSON.parse(t.grants).includes(g.id)
    return {
      id: q.id,
      state: q.state,
      principal: q.user_name,
      intent_sha256: q.digest,
      approve_by: iso(q.decide_by),
      lease_end: q.lease_end ? iso(ends(q)) : null,
      ...(live ? { certificate: q.certificate } : {}),
    }
  }
  // The targets this grant may ask for, by name; nothing about their hosts or other grants.
  api.get('/v1/ssh/targets', async (r) => {
    const { g } = bound(r)
    return {
      targets: all('SELECT * FROM ssh_targets WHERE tenant=? AND active=1 ORDER BY name', g.tenant)
        .filter((t) => JSON.parse(t.grants).includes(g.id))
        .map((t) => ({
          id: t.id,
          name: t.name,
          gate: !!t.gate,
          lease_max: Math.min(Number(t.lease_max), leaseCap(t)),
          login_max: Number(t.login_max),
        })),
    }
  })
  api.post('/v1/ssh/requests', async (r) => {
    const { g, host } = bound(r),
      b = requestInput.parse(r.body)
    sweep()
    const t =
      b.target_id === undefined
        ? get('SELECT * FROM ssh_targets WHERE name=? AND tenant=? AND active=1', b.target!, g.tenant)
        : get('SELECT * FROM ssh_targets WHERE id=? AND tenant=? AND active=1', b.target_id, g.tenant)
    if (!t || !JSON.parse(t.grants).includes(g.id)) missing()
    const key = convert(() => publicKey(b.public_key))
    void key
    if (
      b.login_seconds < 60 ||
      b.login_seconds > t!.login_max ||
      b.lease_seconds < LEASE_MIN ||
      b.lease_seconds > t!.lease_max ||
      // A target set up before the caps came may still name a longer lease_max; the cap holds all the same.
      b.lease_seconds > leaseCap(t!) ||
      b.login_seconds > b.lease_seconds
    )
      refuse('ssh_lifetime_invalid')
    // The target as found, so that asking by name and by id is one request under one key.
    const content = sha256(canon([t!.id, b.public_key, b.purpose, b.lease_seconds, b.login_seconds]))
    const old = get('SELECT * FROM ssh_requests WHERE grant_id=? AND idem=?', g.id, b.idempotency_key)
    if (old) {
      if (old.idem_hash !== content) refuse('ssh_request_changed_under_key')
      return reveal(old, t, g)
    }
    if (paused(g.tenant)) throw new Refusal(403, 'Access is paused')
    if (!t!.polled || t!.polled < now() - POLL) refuse('ssh_host_unavailable')
    // The request and, within a standing allowance, its approval are one write.
    return tx(() => {
      const open_ = get(
        `SELECT count(*) AS n FROM ssh_requests WHERE grant_id=? AND state IN (${OPEN.map(() => '?').join(',')})`,
        g.id,
        ...OPEN,
      )!
      if (Number(open_.n) >= OPEN_LIMIT) refuse('ssh_requests_open_limit')
      admit(t!)
      const id = randomUUID(),
        t0 = now(),
        principalName = leaseUser()
      const intent = canon({
        action: 'ssh.certificate.issue',
        schema: 1,
        workspace: g.tenant,
        request: id,
        grant: g.id,
        host,
        public_key: b.public_key,
        reason: b.purpose,
        target: { id: t!.id, name: t!.name, revision: t!.revision },
        keeper_host: t!.keeper,
        principal: principalName,
        sources: JSON.parse(t!.sources),
        lease_seconds: b.lease_seconds,
        login_seconds: b.login_seconds,
        // The lease user's disk quota, fixed now: the target's, as the owner set it.
        quota: { bytes: Number(t!.quota_bytes), files: Number(t!.quota_files) },
        ...(t!.command ? { command: t!.command } : {}),
        ...(t!.host_group ? { host_group: t!.host_group } : {}),
        requested_at: t0,
        approve_by: t0 + DECIDE,
    })
    run(
      "INSERT INTO ssh_requests(id,tenant,grant_id,host,target,revision,idem,idem_hash,intent,digest,state,user_name,created,decide_by) VALUES(?,?,?,?,?,?,?,?,?,?,'requested',?,?,?)",
      id,
      g.tenant,
      g.id,
      host,
      t!.id,
      t!.revision,
      b.idempotency_key,
      content,
      intent,
      sha256(intent),
      principalName,
      t0,
      t0 + DECIDE,
    )
    event(g.tenant, 'SSH request made', id)
    standingApproval(get('SELECT * FROM ssh_requests WHERE id=?', id)!, t!)
    return reveal(get('SELECT * FROM ssh_requests WHERE id=?', id)!, t, g)
    })
  })
  api.get('/v1/ssh/requests/:id', async (r) => {
    const { g, host } = bound(r),
      id = (r.params as { id: string }).id
    sweep()
    const q = (uuid.safeParse(id).success && mine(id, g, host)) || missing()
    return reveal(q, get('SELECT * FROM ssh_targets WHERE id=?', q.target), g)
  })
  // `:issue` and `:end` arrive as part of the identifier, as for operations.
  api.post('/v1/ssh/requests/:id', async (r) => {
    const { g, host } = bound(r),
      m = /^([0-9a-f-]{36}):(issue|end)$/.exec((r.params as { id: string }).id)
    if (!m || !uuid.safeParse(m[1]).success) return missing()
    const [, id, verb] = m
    return tx(() => {
      sweep()
      const q = mine(id, g, host) ?? missing()
      if (verb === 'end') {
        if (q.state === 'requested') {
          run("UPDATE ssh_requests SET state='expired',ended_at=? WHERE id=?", now(), id)
          event(g.tenant, 'SSH request withdrawn', id)
          return { id, state: 'expired' }
        }
        if (!ENDABLE.includes(q.state)) refuse('ssh_lease_ended')
        endAll('id=?', id)
        event(g.tenant, 'SSH lease ended by requester', id)
        return { id, state: String(get('SELECT state FROM ssh_requests WHERE id=?', id)!.state) }
      }
      if (q.state === 'requested') refuse('ssh_request_not_approved')
      if (q.state === 'denied') refuse('ssh_request_denied')
      if (q.state === 'approved' || q.state === 'creating') refuse('ssh_host_not_ready')
      if (q.state === 'issued') refuse('ssh_lease_invalid')
      if (q.state !== 'ready') refuse('ssh_lease_ended')
      const t = get('SELECT * FROM ssh_targets WHERE id=?', q.target)
      if (!t || !t.active || t.revision !== q.revision || !JSON.parse(t.grants).includes(g.id))
        refuse('ssh_target_changed')
      if (sha256(q.intent) !== q.digest) refuse('ssh_request_changed')
      if (paused(g.tenant)) throw new Refusal(403, 'Access is paused')
      const intent = JSON.parse(q.intent),
        issuedAt = Math.floor(now() / 1000),
        // A shorter end bounds the certificate from the moment it is asked for, confirmed or not.
        notAfter = Math.floor(ends(q) / 1000)
      if (notAfter - issuedAt < 60) refuse('ssh_lease_ended')
      const serial = Number(get('UPDATE ssh_targets SET serial=serial+1 WHERE id=? RETURNING serial', t.id)!.serial)
      const cert = convert(() =>
        userCertificate(keyOf(t, 'certificate'), {
          publicKey: intent.public_key,
          serial: BigInt(serial),
          keyId: 'openpassword:' + id + ':' + g.id,
          principal: q.user_name,
          sources: intent.sources,
          issuedAt,
          lifetime: Math.min(intent.login_seconds, notAfter - issuedAt),
          notAfter,
          // The command the owner approved, from the request, never the target as it stands now.
          ...(intent.command ? { forceCommand: intent.command } : {}),
        }),
      )
      run(
        "UPDATE ssh_requests SET state='issued',serial=?,certificate=?,issued_at=? WHERE id=? AND state='ready'",
        serial,
        cert.line,
        now(),
        id,
      )
      event(g.tenant, 'SSH certificate issued', id)
      return {
        id,
        state: 'issued',
        principal: q.user_name,
        certificate: cert.line,
        valid_after: iso(cert.validAfter * 1000),
        valid_before: iso(cert.validBefore * 1000),
        lease_end: iso(ends(q)),
      }
    })
  })

  // ---- Keeper ---------------------------------------------------------------------------------------------------
  function keeper(r: FastifyRequest) {
    const host = identity(r)
    if (!host) throw new Refusal(403, 'Approved host required')
    const t = get('SELECT * FROM ssh_targets WHERE keeper=? AND tenant=?', String(host.id), String(host.tenant))
    // A retired target's keeper keeps a restricted channel, to be told to remove its leases and to report that it did,
    // until nothing is left to remove. It makes nothing new on it.
    const draining = !!t && !t.active && !!get(`SELECT 1 FROM ssh_requests WHERE target=? AND ${UNDRAINED}`, t.id)
    if (!t || (!t.active && !draining)) throw new Refusal(403, 'Approved host required')
    return { ...t, draining } as Record<string, any>
  }
  // A signed, complete list of the leases this host should hold. The keeper accepts only a newer sequence, so a
  // replayed or stale list cannot be read as the current one; a lease absent from it is a lease to remove.
  api.post('/v1/ssh/keeper/poll', async (r) => {
    const t = keeper(r)
    // The keeper says which list it last took. A broker restored from an older copy, even onto a clock that is behind,
    // numbers the next list past it; the keeper still takes only a higher number, so no older list is read again.
    const b = polled.parse(r.body ?? {})
    return tx(() => {
      sweep()
      // An approved lease made against an earlier revision of the target is closed, never promoted.
      closeStale(String(t.id), Number(t.revision))
      // Nothing new is scheduled while the broker is paused or the target is retired; an approved lease then waits, and
      // fails if the pause outlasts the time to make it.
      if (!t.draining && !paused(String(t.tenant)))
        run("UPDATE ssh_requests SET state='creating' WHERE target=? AND state='approved' AND revision=?", t.id, t.revision)
      // The sequence only rises: it follows the clock, so that a broker restored from an older copy is soon past what its
      // keeper has seen and is read again, while no older list ever is.
      const last = Number(get('SELECT seq FROM ssh_targets WHERE id=?', t.id)!.seq),
        seq = Math.max(last + 1, now(), (b.seen ?? 0) + 1)
      // Never a number the keeper could not give back. Numbers run out only if one was claimed that high; the owner then
      // replaces the list key, which starts the count again under a key no earlier list was signed with.
      if (seq > SEQUENCE_MAX) refuse('ssh_sequence_exhausted')
      run('UPDATE ssh_targets SET seq=?,polled=? WHERE id=?', seq, now(), t.id)
      // A draining target wants nothing: the complete, signed, empty list tells its keeper to remove every lease.
      const wanted = (t.draining ? [] : all(
        `SELECT id,user_name,intent,${ENDS} AS ends FROM ssh_requests WHERE target=? AND state IN ('creating','ready','issued') AND ${ENDS}>? ORDER BY id`,
        t.id,
        now(),
      )).map((q) => {
        // Each lease's quota, and a deploy target's host group, as fixed in its intent.
        const intent = JSON.parse(q.intent),
          quota = quotaOf(intent)
        return {
          bytes: quota.bytes,
          end: Math.floor(q.ends / 1000),
          files: quota.files,
          ...(intent.host_group ? { group: String(intent.host_group) } : {}),
          lease: q.id,
          user: q.user_name,
        }
      })
      // Leases that may be on the host and are no longer wanted: the keeper verifies each gone and reports it, whether
      // or not it ever recorded it. A lost answer therefore leaves nothing the keeper cannot report.
      const cleanup = all(
        `SELECT id,user_name FROM ssh_requests WHERE target=? AND announced=1 AND cleanup_verified=0 AND state IN ('ending','failed','expired','unclean') ORDER BY id`,
        t.id,
      ).map((q) => ({ lease: q.id, user: q.user_name }))
      // Once a lease is in a list the keeper has fetched, the host may have its user.
      for (const w of wanted) run('UPDATE ssh_requests SET announced=1 WHERE id=?', w.lease)
      const snapshot = canon({ cleanup, host: t.keeper, issued: Math.floor(now() / 1000), sequence: seq, v: 3, wanted })
      const signature = sign(null, Buffer.from(SNAPSHOT + snapshot), keyOf(t, 'snapshot')).toString('base64url')
      return { sequence: seq, snapshot, signature }
    })
  })
  api.post('/v1/ssh/keeper/report', async (r) => {
    const t = keeper(r),
      b = report.parse(r.body)
    return tx(() => {
      sweep()
      const q = get('SELECT * FROM ssh_requests WHERE id=? AND target=?', b.lease_id, t.id) ?? missing()
      const counts = JSON.stringify(b.counts)
      if (t.draining && !['removed', 'unclean'].includes(b.state)) refuse('ssh_lease_invalid')
      if (b.state === 'ready') {
        if (q.state !== 'creating') refuse('ssh_lease_invalid')
        run("UPDATE ssh_requests SET state='ready',counts=? WHERE id=?", counts, q.id)
      } else if (b.state === 'enforced') {
        if (!LIVE.includes(q.state)) refuse('ssh_lease_invalid')
        const end = b.end! * 1000
        if (end > q.lease_end) refuse('ssh_lifetime_invalid')
        // Only earlier, and repeating it changes nothing. What the host enforces also bounds what the broker issues.
        run(
          'UPDATE ssh_requests SET acked_end=MIN(COALESCE(acked_end,?),?),desired_end=MIN(COALESCE(desired_end,lease_end),?) WHERE id=?',
          end,
          end,
          end,
          q.id,
        )
      } else if (b.state === 'removed') {
        // Removal is verified only with every kind of leftover searched for and every count zero.
        const clean = evidence.every((k) => b.counts[k] === 0) && Object.values(b.counts).every((n) => n === 0)
        // A live lease is removed early only when its keeper, which alone speaks for the target, says the host restarted
        // and shows every count zero. Repeating it changes nothing.
        if (
          ['requested', 'denied'].includes(q.state) ||
          (LIVE.includes(q.state) && ends(q) > now() && !(b.reason === 'host_restarted' && clean))
        )
          refuse('ssh_lease_invalid')
        // Zero counts, and at least one of them, is the keeper's word that nothing of the lease is left. An unclean lease
        // keeps its state until the owner clears it; this only records that the cleanup was verified.
        if (clean)
          run(
            `UPDATE ssh_requests SET state=CASE WHEN state IN ('ending','approved','creating','ready','issued') THEN 'removed' ELSE state END,removed_at=?,counts=?,cleanup_verified=1 WHERE id=?`,
            now(),
            counts,
            q.id,
          )
        // An incomplete removal closes nothing, and takes back any earlier verified one.
        else
          run(
            `UPDATE ssh_requests SET state=CASE WHEN state='removed' THEN 'unclean' ELSE state END,removed_at=NULL,counts=?,cleanup_verified=0 WHERE id=?`,
            counts,
            q.id,
          )
      } else if (b.state === 'failed') {
        if (!['approved', 'creating'].includes(q.state)) refuse('ssh_lease_invalid')
        run("UPDATE ssh_requests SET state='failed',ended_at=?,counts=?,removed_at=NULL,cleanup_verified=0 WHERE id=?", now(), counts, q.id)
      } else {
        if (['requested', 'denied'].includes(q.state)) refuse('ssh_lease_invalid')
        run("UPDATE ssh_requests SET state='unclean',ended_at=?,counts=?,removed_at=NULL,cleanup_verified=0 WHERE id=?", now(), counts, q.id)
      }
      if (b.boot) run('UPDATE ssh_requests SET boot_id=? WHERE id=?', b.boot, q.id)
      event(t.tenant, 'SSH lease ' + b.state + (b.reason ? ' after a host restart (boot ' + b.boot + ')' : ''), q.id)
      return { ok: true }
    })
  })
}

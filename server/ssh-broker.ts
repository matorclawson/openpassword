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
import { SshError, authorityLine, publicKey, sources as checkSources, userCertificate } from './ssh-certificate.ts'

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
// A lease that is ending still has its user on the host until the keeper reports it removed.
const OCCUPIED = [...LIVE, 'ending']
// Leases that were made, or may have been, and whose removal the keeper has not yet reported. Unclean ones are
// reported already, and are dealt with by the owner (clear).
const UNDRAINED = `approved_at IS NOT NULL AND removed_at IS NULL AND state IN ('approved','creating','ready','issued','ending','expired','failed')`
const OPEN = ['requested', 'approved', 'creating', 'ready']
const ENDABLE = ['approved', 'creating', 'ready', 'issued']
const SNAPSHOT = 'OpenPassword.ssh.snapshot.1\n'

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

const targetFields = {
  name: z.string().trim().min(1).max(100),
  keeper_host: z.string().uuid(),
  sources: z.array(z.string().max(64)).min(1).max(4),
  grants: z.array(z.string().uuid()).max(100).default([]),
  login_max: z.number().int().min(60).max(3600).default(3600),
  lease_max: z.number().int().min(LEASE_MIN).max(14400).default(14400),
  capacity: z.number().int().min(1).max(8).default(8),
}
const targetInput = z.object(targetFields).strict()
const requestInput = z
  .object({
    target_id: z.string().uuid(),
    public_key: z.string().max(200),
    purpose: z.string().trim().min(1).max(200),
    lease_seconds: z.number().int().default(3600),
    login_seconds: z.number().int().default(900),
    idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{16,100}$/),
  })
  .strict()
const decision = z
  .object({
    decision: z.enum(['approve', 'deny']),
    shown_request_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
const report = z
  .object({
    lease_id: z.string().uuid(),
    state: z.enum(['ready', 'removed', 'failed', 'unclean']),
    counts: z.record(z.string().max(40), z.number().int().min(0).max(1_000_000_000)).default({}),
  })
  .strict()
const uuid = z.string().uuid()

export type SshBrokerDeps = {
  session: (r: FastifyRequest) => Principal
  grant: (r: FastifyRequest) => Row
  identity: (r: FastifyRequest) => Row | undefined
  event: (tenant: string, action: string, id: string) => void
  seal: (value: unknown, context: string) => string
  open: (value: string, context: string) => any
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
      serial INTEGER,certificate TEXT,issued_at INTEGER,ended_at INTEGER,removed_at INTEGER,counts TEXT,cleanup_verified INTEGER NOT NULL DEFAULT 0,
      UNIQUE(grant_id,idem));
    CREATE INDEX IF NOT EXISTS ssh_requests_target ON ssh_requests(target,state);`)
  if (!(db.prepare('PRAGMA table_info(ssh_requests)').all() as Row[]).some((c) => c.name === 'cleanup_verified'))
    db.exec('ALTER TABLE ssh_requests ADD COLUMN cleanup_verified INTEGER NOT NULL DEFAULT 0')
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
      revision: t.revision,
      active: !!t.active,
      authority: authorityLine(certificate),
      snapshot_key: x,
      snapshot_key_sha256: sha256(x),
      keeper_polled_at: t.polled ? iso(t.polled) : null,
    }
  }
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
    run("UPDATE ssh_requests SET state='expired',ended_at=? WHERE state IN ('ready','issued') AND lease_end<=?", t, t)
  }
  function admit(t: Row) {
    if (!t.polled || t.polled < now() - POLL) refuse('ssh_host_unavailable')
    const count = (states: string[]) =>
      Number(
        get(`SELECT count(*) AS n FROM ssh_requests WHERE target=? AND state IN (${states.map(() => '?').join(',')})`, t.id, ...states)!.n,
      )
    // At most four leases being made at once, and a host with three unclean leases takes no more until they are cleared.
    if (count(OCCUPIED) >= t.capacity || count(['approved', 'creating']) >= 4 || count(['unclean']) >= 3)
      refuse('ssh_host_unavailable')
  }
  function endAll(where: string, ...p: (string | number)[]) {
    // Leaving the wanted set is what makes the keeper remove a lease.
    run(
      `UPDATE ssh_requests SET state='ending',ended_at=? WHERE state IN ('approved','creating','ready','issued') AND ${where}`,
      now(),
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
  function checkTarget(s: Principal, b: z.infer<typeof targetInput>, own?: string) {
    const keeper = get(
      'SELECT id FROM cli_hosts WHERE id=? AND tenant=? AND revoked=0 AND pub IS NOT NULL',
      b.keeper_host,
      s.tenant,
    )
    const taken = get('SELECT id FROM ssh_targets WHERE keeper=?', b.keeper_host)
    if (!keeper || (taken && taken.id !== own) || b.login_max > b.lease_max) refuse('ssh_target_invalid')
    convert(() => checkSources(b.sources))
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
      'INSERT INTO ssh_targets VALUES(?,?,?,?,?,?,?,?,?,1,1,0,0,0,?)',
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
          !same(JSON.parse(t.grants), b.grants))
      )
        refuse('ssh_target_changed')
      run(
        'UPDATE ssh_targets SET name=?,keeper=?,sources=?,grants=?,login_max=?,lease_max=?,capacity=?,revision=revision+1,active=1 WHERE id=?',
        b.name,
        b.keeper_host,
        JSON.stringify(b.sources),
        JSON.stringify(b.grants),
        b.login_max,
        b.lease_max,
        b.capacity,
        id,
      )
      run("UPDATE ssh_requests SET state='denied',ended_at=? WHERE target=? AND state='requested'", now(), id)
    })
    event(s.tenant, 'SSH target changed', id)
    return publicView(get('SELECT * FROM ssh_targets WHERE id=?', t.id)!)
  })
  api.delete('/admin/ssh/targets/:id', async (r) => {
    const s = ownerOnly(r),
      id = uuid.parse((r.params as { id: string }).id)
    get('SELECT id FROM ssh_targets WHERE id=? AND tenant=?', id, s.tenant) ?? missing()
    tx(() => {
      run('UPDATE ssh_targets SET active=0,revision=revision+1 WHERE id=?', id)
      run("UPDATE ssh_requests SET state='denied',ended_at=? WHERE target=? AND state='requested'", now(), id)
      endAll('target=?', id)
    })
    event(s.tenant, 'SSH target retired', id)
    return { ok: true }
  })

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
    removed_at: q.removed_at ? iso(q.removed_at) : null,
    counts: q.counts ? JSON.parse(q.counts) : null,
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
      if (!t || !t.active || t.revision !== q.revision || !JSON.parse(t.grants).includes(q.grant_id))
        refuse('ssh_target_changed')
      // The same limits as when the request was made, checked again now that the lease would begin: the host may have
      // stopped polling, filled up or become unclean while the owner decided.
      admit(t)
      const t0 = now(),
        intent = JSON.parse(q.intent)
      run(
        "UPDATE ssh_requests SET state='approved',approved_at=?,ready_by=?,lease_end=? WHERE id=?",
        t0,
        t0 + READY,
        t0 + intent.lease_seconds * 1000,
        id,
      )
      event(s.tenant, 'SSH request approved', id)
      return { id, state: 'approved', lease_end: iso(t0 + intent.lease_seconds * 1000) }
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
      return { id, state: 'ending' }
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
      q.lease_end > now() &&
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
      lease_end: q.lease_end ? iso(q.lease_end) : null,
      ...(live ? { certificate: q.certificate } : {}),
    }
  }
  api.post('/v1/ssh/requests', async (r) => {
    const { g, host } = bound(r),
      b = requestInput.parse(r.body)
    sweep()
    const t = get('SELECT * FROM ssh_targets WHERE id=? AND tenant=? AND active=1', b.target_id, g.tenant)
    if (!t || !JSON.parse(t.grants).includes(g.id)) missing()
    const key = convert(() => publicKey(b.public_key))
    void key
    if (
      b.login_seconds < 60 ||
      b.login_seconds > t!.login_max ||
      b.lease_seconds < LEASE_MIN ||
      b.lease_seconds > t!.lease_max ||
      b.login_seconds > b.lease_seconds
    )
      refuse('ssh_lifetime_invalid')
    const content = sha256(canon([b.target_id, b.public_key, b.purpose, b.lease_seconds, b.login_seconds]))
    const old = get('SELECT * FROM ssh_requests WHERE grant_id=? AND idem=?', g.id, b.idempotency_key)
    if (old) {
      if (old.idem_hash !== content) refuse('ssh_request_changed_under_key')
      return reveal(old, t, g)
    }
    if (paused(g.tenant)) throw new Refusal(403, 'Access is paused')
    if (!t!.polled || t!.polled < now() - POLL) refuse('ssh_host_unavailable')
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
    return reveal(get('SELECT * FROM ssh_requests WHERE id=?', id)!, t, g)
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
        return { id, state: 'ending' }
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
        notAfter = Math.floor(q.lease_end / 1000)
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
        lease_end: iso(q.lease_end),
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
    z.object({}).strict().parse(r.body ?? {})
    return tx(() => {
      sweep()
      if (!t.draining) run("UPDATE ssh_requests SET state='creating' WHERE target=? AND state='approved'", t.id)
      const seq = Number(get('UPDATE ssh_targets SET seq=seq+1,polled=? WHERE id=? RETURNING seq', now(), t.id)!.seq)
      // A draining target wants nothing: the complete, signed, empty list tells its keeper to remove every lease.
      const wanted = (t.draining ? [] : all(
        `SELECT id,user_name,lease_end FROM ssh_requests WHERE target=? AND state IN ('creating','ready','issued') AND lease_end>? ORDER BY id`,
        t.id,
        now(),
      )).map((q) => ({ end: Math.floor(q.lease_end / 1000), lease: q.id, user: q.user_name }))
      const snapshot = canon({ host: t.keeper, issued: Math.floor(now() / 1000), sequence: seq, v: 1, wanted })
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
      } else if (b.state === 'removed') {
        if (['requested', 'denied'].includes(q.state) || (LIVE.includes(q.state) && q.lease_end > now()))
          refuse('ssh_lease_invalid')
        // Zero counts, and at least one of them, is the keeper's word that nothing of the lease is left. An unclean lease
        // keeps its state until the owner clears it; this only records that the cleanup was verified.
        const verified = Object.keys(b.counts).length > 0 && Object.values(b.counts).every((n) => n === 0) ? 1 : 0
        run(
          `UPDATE ssh_requests SET state=CASE WHEN state IN ('ending','approved','creating','ready','issued') THEN 'removed' ELSE state END,removed_at=?,counts=?,cleanup_verified=? WHERE id=?`,
          now(),
          counts,
          verified,
          q.id,
        )
      } else if (b.state === 'failed') {
        if (!['approved', 'creating'].includes(q.state)) refuse('ssh_lease_invalid')
        run("UPDATE ssh_requests SET state='failed',ended_at=?,counts=? WHERE id=?", now(), counts, q.id)
      } else {
        if (['requested', 'denied'].includes(q.state)) refuse('ssh_lease_invalid')
        run("UPDATE ssh_requests SET state='unclean',ended_at=?,counts=? WHERE id=?", now(), counts, q.id)
      }
      event(t.tenant, 'SSH lease ' + b.state, q.id)
      return { ok: true }
    })
  })
}

// An agent asks for a key by name; the owner approves once (or a standing rule of the owner's does); the agent's computer
// then receives the key, for one command or for a file that is deleted when the access ends.
//
// Who is asking is two proofs together: the enrolled computer's (`OpenPassword-Host`, its nonce accepted once) and the
// agent's signature over that same request (`OpenPassword-Agent`). An agent is a name and its own key. A rule names the
// key, so another key under the same agent name matches nothing and waits for the owner. No value is stored here, and
// none appears in an event, a view or a refusal: it is read from the vault item when it is issued.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { createPublicKey, createHash, randomUUID, verify } from 'node:crypto'
import { z } from 'zod'
import { Refusal } from './refusal.ts'
import { digest } from './store.ts'

// An unanswered request lapses after a day, so abandoned ones do not fill a computer's places for good.
export const secretAccessLimits = { waiting: 20, waitingMs: 86400000, maxHours: 720 } as const

const agentName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/)
// What the agent calls the key. The owner chooses which item it is, so it need not be an item's title.
const keyName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\x00-\x1f\x7f‪-‮⁦-⁩]+$/)
const hours = z.number().int().min(1).max(secretAccessLimits.maxHours)
const agentKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const releaseReason = z.enum(['expired', 'revoked', 'dropped', 'unreachable'])

export const agentKeyFingerprint = (key: string) =>
  createHash('sha256')
    .update(Buffer.from(key, 'base64url'))
    .digest('hex')
    .slice(0, 16)
    .replace(/(.{4})(?!$)/g, '$1 ')

export type SecretAccessState = 'waiting' | 'approved' | 'denied' | 'revoked' | 'expired'
export type SecretAccessView = {
  id: string
  state: SecretAccessState
  name: string
  purpose: string
  agent: string
  key_fingerprint: string
  host: { id: string; label: string }
  hours: number
  item: { id: string; title: string } | null
  rule_id: string | null
  created_at: string
  expires_at: string | null
  delivered_at: string | null
  released: string | null
}
export type SecretRuleView = {
  id: string
  name: string
  agent: string
  key_fingerprint: string
  host: { id: string; label: string }
  item: { id: string; title: string } | null
  hours: number
  until: string | null
}

type Row = Record<string, unknown>
type Principal = { tenant: string; role: string }

export function secretAccess(
  api: FastifyInstance,
  db: DatabaseSync,
  broker: {
    origin: string
    host: (r: FastifyRequest) => Row | undefined
    session: (r: FastifyRequest) => Principal
    actor: (id: string) => void
    event: (tenant: string, action: string, subject: string) => void
    tx: <T>(fn: () => T) => T
    open: (envelope: string, id: string) => unknown
    // The workspace's emergency stop: while it is on, no key leaves.
    paused: (tenant: string) => boolean
  },
) {
  db.exec(`CREATE TABLE IF NOT EXISTS secret_access(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,host TEXT NOT NULL,agent TEXT NOT NULL,key TEXT NOT NULL,name TEXT NOT NULL,purpose TEXT NOT NULL,hours INTEGER NOT NULL,state TEXT NOT NULL,item TEXT,rule TEXT,created INTEGER NOT NULL,decided INTEGER,expires INTEGER,delivered INTEGER,released TEXT);
    CREATE INDEX IF NOT EXISTS secret_access_agent ON secret_access(host,key,name);
    CREATE INDEX IF NOT EXISTS secret_access_tenant ON secret_access(tenant,state);
    CREATE TABLE IF NOT EXISTS secret_rules(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,host TEXT NOT NULL,agent TEXT NOT NULL,key TEXT NOT NULL,name TEXT NOT NULL,item TEXT NOT NULL,hours INTEGER NOT NULL,expires INTEGER,created INTEGER NOT NULL,UNIQUE(host,key,agent,name));`)
  const { event, tx } = broker
  function fail(status: number, message: string): never {
    throw new Refusal(status, message)
  }
  const iso = (v: unknown) => (v ? new Date(Number(v)).toISOString() : null)
  const hostOf = (tenant: unknown, host: unknown) =>
    db
      .prepare('SELECT label FROM cli_hosts WHERE id=? AND tenant=? AND revoked=0')
      .get(String(host), String(tenant))
  const itemOf = (tenant: unknown, item: unknown) =>
    item
      ? db
          .prepare('SELECT id,title,envelope FROM items WHERE id=? AND tenant=?')
          .get(String(item), String(tenant))
      : undefined
  // Whether an approved access still hands out its key: not past its end, its computer still connected and its item
  // still in the vault.
  function stateOf(row: Row): SecretAccessState {
    if (row.state === 'waiting' && Number(row.created) + secretAccessLimits.waitingMs <= Date.now())
      return 'expired'
    if (row.state !== 'approved') return row.state as SecretAccessState
    if (Number(row.expires) <= Date.now()) return 'expired'
    if (!hostOf(row.tenant, row.host) || !itemOf(row.tenant, row.item)) return 'revoked'
    return 'approved'
  }
  function view(row: Row): SecretAccessView {
    const host = hostOf(row.tenant, row.host),
      item = itemOf(row.tenant, row.item)
    return {
      id: String(row.id),
      state: stateOf(row),
      name: String(row.name),
      purpose: String(row.purpose),
      agent: String(row.agent),
      key_fingerprint: agentKeyFingerprint(String(row.key)),
      host: { id: String(row.host), label: host ? String(host.label) : '' },
      hours: Number(row.hours),
      item: item ? { id: String(item.id), title: String(item.title) } : null,
      rule_id: row.rule ? String(row.rule) : null,
      created_at: iso(row.created)!,
      expires_at: iso(row.expires),
      delivered_at: iso(row.delivered),
      released: row.released ? String(row.released) : null,
    }
  }
  function ruleView(row: Row): SecretRuleView {
    const host = hostOf(row.tenant, row.host),
      item = itemOf(row.tenant, row.item)
    return {
      id: String(row.id),
      name: String(row.name),
      agent: String(row.agent),
      key_fingerprint: agentKeyFingerprint(String(row.key)),
      host: { id: String(row.host), label: host ? String(host.label) : '' },
      item: item ? { id: String(item.id), title: String(item.title) } : null,
      hours: Number(row.hours),
      until: iso(row.expires),
    }
  }

  // ---- The agent's side ----

  // The computer's proof, then the agent's signature over that exact proof and body, so neither can be replayed or moved
  // to another request.
  function caller(r: FastifyRequest, key: string) {
    const host = broker.host(r) ?? fail(403, 'Approved host required')
    const signature = r.headers['openpassword-agent']
    if (typeof signature !== 'string' || !/^[\w-]{86}$/.test(signature)) fail(403, 'Agent signature required')
    const body = r.body === undefined ? '' : JSON.stringify(r.body)
    const message = [
      'OpenPassword.agent.1',
      broker.origin,
      r.method,
      r.url,
      digest(body),
      String(r.headers['openpassword-host']),
    ].join('\n')
    let good = false
    try {
      good = verify(
        null,
        Buffer.from(message),
        createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: key } }),
        Buffer.from(signature, 'base64url'),
      )
    } catch {
      good = false
    }
    if (!good) fail(403, 'Agent signature refused')
    broker.actor(String(host.id))
    return host
  }
  const id = z.object({ id: z.string().uuid() })
  // The request this agent made. Another agent's, or another computer's, is answered as if it did not exist.
  function own(r: FastifyRequest) {
    const host = broker.host(r) ?? fail(403, 'Approved host required')
    const row = db
      .prepare('SELECT * FROM secret_access WHERE id=? AND host=?')
      .get(id.parse(r.params).id, String(host.id))
    if (!row) fail(404, 'No such request for this agent')
    try {
      caller(r, String(row.key))
    } catch (e) {
      if (e instanceof Refusal && e.message.startsWith('Agent signature'))
        fail(404, 'No such request for this agent')
      throw e
    }
    return row
  }
  const answer = (row: Row) => ({
    id: String(row.id),
    state: stateOf(row),
    expires_at: iso(row.expires),
    approve_url: broker.origin + '/approvals',
  })

  api.post('/v1/secrets/requests', async (r) => {
    const b = z
      .object({ agent: agentName, key: agentKey, name: keyName, purpose: z.string().trim().min(1).max(200), hours })
      .strict()
      .parse(r.body)
    const host = caller(r, b.key),
      tenant = String(host.tenant),
      hostId = String(host.id)
    return tx(() => {
      // The same agent asking for the same name again is the same request while it waits or its access is live.
      const earlier = db
        .prepare(
          "SELECT * FROM secret_access WHERE host=? AND key=? AND agent=? AND name=? AND state IN ('waiting','approved') ORDER BY created DESC",
        )
        .get(hostId, b.key, b.agent, b.name)
      if (earlier && ['waiting', 'approved'].includes(stateOf(earlier))) {
        if (earlier.state === 'waiting')
          db.prepare('UPDATE secret_access SET purpose=?,hours=? WHERE id=?').run(
            b.purpose,
            b.hours,
            String(earlier.id),
          )
        return answer(db.prepare('SELECT * FROM secret_access WHERE id=?').get(String(earlier.id))!)
      }
      const rule = db
        .prepare(
          'SELECT * FROM secret_rules WHERE tenant=? AND host=? AND key=? AND agent=? AND name=? AND (expires IS NULL OR expires>?)',
        )
        .get(tenant, hostId, b.key, b.agent, b.name, Date.now())
      const standing = rule && itemOf(tenant, rule.item) ? rule : undefined
      if (!standing) {
        const waiting = db
          .prepare("SELECT count(*) AS n FROM secret_access WHERE host=? AND state='waiting' AND created>?")
          .get(hostId, Date.now() - secretAccessLimits.waitingMs)
        if (Number(waiting?.n) >= secretAccessLimits.waiting)
          fail(429, 'This computer already has ' + secretAccessLimits.waiting + ' key requests waiting for the owner')
      }
      const access = randomUUID(),
        now = Date.now()
      // A rule's own end date also ends what it approves.
      const expires = standing
        ? Math.min(
            now + Math.min(b.hours, Number(standing.hours)) * 3600000,
            standing.expires ? Number(standing.expires) : Infinity,
          )
        : null
      db.prepare('INSERT INTO secret_access VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)').run(
        access,
        tenant,
        hostId,
        b.agent,
        b.key,
        b.name,
        b.purpose,
        b.hours,
        standing ? 'approved' : 'waiting',
        standing ? String(standing.item) : null,
        standing ? String(standing.id) : null,
        now,
        standing ? now : null,
        expires,
      )
      event(tenant, standing ? 'Key request approved by a standing rule' : 'Key requested', access)
      return answer(db.prepare('SELECT * FROM secret_access WHERE id=?').get(access)!)
    })
  })
  api.post('/v1/secrets/requests/:id/status', async (r) => {
    z.object({}).strict().parse(r.body ?? {})
    return answer(own(r))
  })
  api.post('/v1/secrets/requests/:id/issue', async (r: FastifyRequest, reply: FastifyReply) => {
    const b = z.object({ delivery: z.enum(['command', 'file']) }).strict().parse(r.body)
    const row = own(r)
    reply.header('Cache-Control', 'no-store')
    return tx(() => {
      if (broker.paused(String(row.tenant))) fail(423, 'Workspace dispatch paused')
      const state = stateOf(row)
      if (state !== 'approved') fail(409, 'This access is ' + state + ', so the key is not sent')
      const item = itemOf(row.tenant, row.item)!
      const value = broker.open(String(item.envelope), String(item.id))
      if (typeof value !== 'string') fail(409, 'The key is not available')
      db.prepare('UPDATE secret_access SET delivered=?,released=NULL WHERE id=?').run(Date.now(), String(row.id))
      event(
        String(row.tenant),
        b.delivery === 'file' ? 'Key delivered to a file' : 'Key delivered to a command',
        String(row.id),
      )
      return { value, expires_at: iso(row.expires) }
    })
  })
  api.post('/v1/secrets/requests/:id/release', async (r) => {
    const { reason } = z.object({ reason: releaseReason }).strict().parse(r.body)
    const row = own(r)
    return tx(() => {
      db.prepare('UPDATE secret_access SET released=? WHERE id=?').run(reason, String(row.id))
      event(String(row.tenant), 'Key file deleted: ' + reason, String(row.id))
      return { ok: true }
    })
  })

  // ---- The owner's side ----

  function owner(r: FastifyRequest) {
    const s = broker.session(r)
    if (s.role !== 'owner') fail(403, 'Owner required')
    return s
  }
  const find = (r: FastifyRequest, tenant: string) =>
    db.prepare('SELECT * FROM secret_access WHERE id=? AND tenant=?').get(id.parse(r.params).id, tenant) ??
    fail(404, 'This request is not in this workspace')
  const list = (tenant: string) => ({
    requests: db
      .prepare('SELECT * FROM secret_access WHERE tenant=? ORDER BY created DESC LIMIT 100')
      .all(tenant)
      .map(view),
    rules: db.prepare('SELECT * FROM secret_rules WHERE tenant=? ORDER BY created').all(tenant).map(ruleView),
    items: db
      .prepare('SELECT id,title,username FROM items WHERE tenant=? ORDER BY title')
      .all(tenant)
      .map((i) => ({ id: String(i.id), title: String(i.title), username: String(i.username) })),
  })
  function addRule(tenant: string, from: Row, name: string, item: string, maxHours: number, until: number | null) {
    const rule = randomUUID()
    db.prepare(
      'INSERT INTO secret_rules VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(host,key,agent,name) DO UPDATE SET id=excluded.id,item=excluded.item,hours=excluded.hours,expires=excluded.expires',
    ).run(
      rule,
      tenant,
      String(from.host),
      String(from.agent),
      String(from.key),
      name,
      item,
      maxHours,
      until,
      Date.now(),
    )
    event(tenant, 'Standing key rule added', rule)
    return rule
  }

  api.get('/admin/secret-access', async (r) => list(owner(r).tenant))
  api.post('/admin/secret-access/:id/approve', async (r) => {
    const s = owner(r),
      b = z
        .object({
          item_id: z.string().min(1).max(100),
          hours,
          // What the owner was shown: the agent may ask again with another purpose or length while the page is open.
          shown_purpose: z.string().max(200),
          always: z.boolean().optional(),
        })
        .strict()
        .parse(r.body)
    return tx(() => {
      const row = find(r, s.tenant)
      if (stateOf(row) !== 'waiting') fail(409, 'This request has ended or has already been decided')
      if (row.purpose !== b.shown_purpose)
        fail(409, 'This is not the request you were shown. Reload the page')
      if (!hostOf(s.tenant, row.host)) fail(409, 'The computer that asked has been removed')
      if (!itemOf(s.tenant, b.item_id)) fail(404, 'Item unavailable')
      const now = Date.now()
      const rule = b.always ? addRule(s.tenant, row, String(row.name), b.item_id, b.hours, null) : null
      db.prepare("UPDATE secret_access SET state='approved',item=?,hours=?,decided=?,expires=?,rule=? WHERE id=?").run(
        b.item_id,
        b.hours,
        now,
        now + b.hours * 3600000,
        rule,
        String(row.id),
      )
      event(s.tenant, 'Key request approved', String(row.id))
      return view(find(r, s.tenant))
    })
  })
  api.post('/admin/secret-access/:id/deny', async (r) => {
    const s = owner(r)
    z.object({}).strict().parse(r.body ?? {})
    return tx(() => {
      const row = find(r, s.tenant)
      if (row.state !== 'waiting') fail(409, 'This request has already been decided')
      db.prepare("UPDATE secret_access SET state='denied',decided=? WHERE id=?").run(Date.now(), String(row.id))
      event(s.tenant, 'Key request refused', String(row.id))
      return { state: 'denied' }
    })
  })
  // Ends an access. A rule that would approve the same agent and name again goes with it, or the next ask would undo
  // the revoke unseen.
  api.post('/admin/secret-access/:id/revoke', async (r) => {
    const s = owner(r)
    z.object({}).strict().parse(r.body ?? {})
    return tx(() => {
      const row = find(r, s.tenant)
      if (row.state !== 'approved') fail(409, 'There is no access to revoke')
      db.prepare("UPDATE secret_access SET state='revoked',decided=? WHERE id=?").run(Date.now(), String(row.id))
      const rules = db
        .prepare('DELETE FROM secret_rules WHERE host=? AND key=? AND agent=? AND name=?')
        .run(String(row.host), String(row.key), String(row.agent), String(row.name)).changes
      event(s.tenant, 'Key access revoked', String(row.id))
      return { state: 'revoked', rule_removed: !!rules, delivered: !!row.delivered }
    })
  })
  // A standing rule for an agent the owner has approved before (its key is the one approved), for any name.
  api.post('/admin/secret-rules', async (r) => {
    const s = owner(r),
      b = z
        .object({
          access_id: z.string().uuid(),
          name: keyName,
          item_id: z.string().min(1).max(100),
          hours,
          days: z.number().int().min(1).max(3650).optional(),
        })
        .strict()
        .parse(r.body)
    return tx(() => {
      const from =
        db
          .prepare("SELECT * FROM secret_access WHERE id=? AND tenant=? AND state IN ('approved','revoked')")
          .get(b.access_id, s.tenant) ?? fail(404, 'Choose an agent you have approved before')
      if (!hostOf(s.tenant, from.host)) fail(409, 'That computer has been removed')
      if (!itemOf(s.tenant, b.item_id)) fail(404, 'Item unavailable')
      const rule = addRule(
        s.tenant,
        from,
        b.name,
        b.item_id,
        b.hours,
        b.days ? Date.now() + b.days * 86400000 : null,
      )
      return ruleView(db.prepare('SELECT * FROM secret_rules WHERE id=?').get(rule)!)
    })
  })
  // Removing a rule stops it approving. With `revoke`, what it approved ends too.
  api.delete('/admin/secret-rules/:id', async (r) => {
    const s = owner(r),
      { revoke } = z.object({ revoke: z.enum(['true', 'false']).optional() }).strict().parse(r.query)
    return tx(() => {
      const rule =
        db.prepare('SELECT * FROM secret_rules WHERE id=? AND tenant=?').get(id.parse(r.params).id, s.tenant) ??
        fail(404, 'Rule unavailable')
      db.prepare('DELETE FROM secret_rules WHERE id=?').run(String(rule.id))
      event(s.tenant, 'Standing key rule removed', String(rule.id))
      if (revoke === 'true')
        for (const row of db
          .prepare("SELECT id FROM secret_access WHERE rule=? AND state='approved'")
          .all(String(rule.id))) {
          db.prepare("UPDATE secret_access SET state='revoked',decided=? WHERE id=?").run(Date.now(), String(row.id))
          event(s.tenant, 'Key access revoked', String(row.id))
        }
      return { ok: true }
    })
  })

  return {
    // The requests waiting for this owner, for the Approvals list and its count.
    waiting: (tenant: string) =>
      db
        .prepare("SELECT * FROM secret_access WHERE tenant=? AND state='waiting' AND created>? ORDER BY created")
        .all(tenant, Date.now() - secretAccessLimits.waitingMs)
        .map(view),
  }
}

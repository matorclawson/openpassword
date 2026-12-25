// An agent is its own record: paired first, given access later. Its tokens say who is asking and nothing about what it
// may do, so they open no route that needs a grant. The tables are its own, so no grant code and no earlier release
// reads an agent as a grant.
import type { DatabaseSync } from 'node:sqlite'
import { randomBytes, randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { digest, opaque } from './store.ts'
import { Refusal } from './refusal.ts'

const ACCESS_FOR = 900000
// From the last refresh: an agent has no grant to end with.
const REFRESH_FOR = 30 * 86400000
const PAIRING_FOR = 86400000
const PAIRINGS_PER_COMPUTER = 10
const RECEIPT_FOR = 60000

type Deps = {
  origin: string
  // The computer's proof on this request: null when there is none.
  computer: (r: FastifyRequest) => Record<string, any> | null
  session: (r: FastifyRequest) => { tenant: string; role: string }
  event: (tenant: string, action: string, subject: string) => void
  actor: (id: string) => void
  tx: <T>(fn: () => T) => T
  seal: (value: unknown, context: string) => string
  open: (value: string, context: string) => any
  limit: (r: FastifyRequest, id: string) => void
}

export function agents(api: FastifyInstance, db: DatabaseSync, deps: Deps) {
  const { computer, session, event, actor, tx, seal, open, limit } = deps
  db.exec(`CREATE TABLE IF NOT EXISTS agents(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,label TEXT NOT NULL,host TEXT NOT NULL,created INTEGER NOT NULL,revoked INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS agent_pairs(id TEXT PRIMARY KEY,code TEXT NOT NULL UNIQUE,label TEXT NOT NULL,tenant TEXT NOT NULL,host TEXT NOT NULL,expires INTEGER NOT NULL,agent TEXT,again TEXT);
    CREATE TABLE IF NOT EXISTS agent_families(id TEXT PRIMARY KEY,agent TEXT NOT NULL,access TEXT NOT NULL,access_until INTEGER NOT NULL,refresh TEXT NOT NULL,refresh_until INTEGER NOT NULL,ended INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS agent_families_access ON agent_families(access);
    CREATE INDEX IF NOT EXISTS agent_families_refresh ON agent_families(refresh);
    CREATE TABLE IF NOT EXISTS agent_retired(refresh TEXT PRIMARY KEY,family TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS agent_grants(id TEXT PRIMARY KEY,agent TEXT NOT NULL,tenant TEXT NOT NULL,kind TEXT NOT NULL,target TEXT NOT NULL,revision INTEGER NOT NULL,active INTEGER NOT NULL,UNIQUE(agent,kind,target));
    CREATE TABLE IF NOT EXISTS agent_receipts(code TEXT NOT NULL,attempt TEXT NOT NULL,family TEXT NOT NULL,expires INTEGER NOT NULL,sealed TEXT NOT NULL,PRIMARY KEY(code,attempt))`)
  const get = (sql: string, ...values: (string | number)[]) =>
    db.prepare(sql).get(...values) as Record<string, any> | undefined
  const run = (sql: string, ...values: (string | number | null)[]) => db.prepare(sql).run(...values)
  const iso = (t: number) => new Date(t).toISOString()
  function fail(status: number, message: string): never {
    throw new Refusal(status, message)
  }
  const paired = (r: FastifyRequest) => computer(r) ?? fail(403, 'An agent is paired from a connected computer')
  // The agent is not revoked and the request carries the proof of the agent's own computer, which is still connected.
  function standing(r: FastifyRequest, agentId: string) {
    const a =
      get('SELECT * FROM agents WHERE id=? AND revoked=0', agentId) ?? fail(401, 'Agent access revoked')
    const host = computer(r)
    if (!host || host.id !== a.host || host.tenant !== a.tenant) fail(403, 'Requesting host required')
    return a
  }
  function tokens(agent: string, access: string, refresh: string, accessUntil: number, refreshUntil: number) {
    return {
      agent_id: agent,
      access_token: access,
      refresh_token: refresh,
      access_expires_at: iso(accessUntil),
      refresh_expires_at: iso(refreshUntil),
    }
  }

  api.post('/v1/agents/authorizations', async (r) => {
    const b = z
        .object({ device_name: z.string().trim().min(1).max(100), agent_id: z.string().min(1).max(100).optional() })
        .strict()
        .parse(r.body),
      host = paired(r),
      code = opaque(),
      user = randomBytes(5).toString('hex').toUpperCase(),
      id = randomUUID(),
      expires = Date.now() + PAIRING_FOR
    actor(String(host.id))
    tx(() => {
      // Signing in again keeps the agent, under the name the owner knows it by.
      const known = b.agent_id
        ? (get('SELECT label FROM agents WHERE id=? AND tenant=? AND host=? AND revoked=0', b.agent_id, String(host.tenant), String(host.id)) ??
          fail(409, 'That agent cannot sign in again from this computer'))
        : undefined
      run('DELETE FROM agent_pairs WHERE expires<=?', Date.now())
      const waiting = get('SELECT count(*) AS n FROM agent_pairs WHERE host=? AND agent IS NULL', String(host.id))
      if (Number(waiting?.n) >= PAIRINGS_PER_COMPUTER)
        fail(409, 'This computer already has ' + PAIRINGS_PER_COMPUTER + ' agents waiting for the owner')
      run(
        'INSERT INTO agent_pairs VALUES(?,?,?,?,?,?,NULL,?)',
        id,
        digest(code),
        known ? String(known.label) : b.device_name,
        String(host.tenant),
        String(host.id),
        expires,
        b.agent_id ?? null,
      )
      event(String(host.tenant), 'Agent pairing requested', id)
    })
    return {
      pairing_id: id,
      device_code: code,
      user_code: user,
      verification_url: deps.origin + '/approvals',
      expires_at: iso(expires),
      interval_seconds: 5,
    }
  })

  // Approving a pairing adds an agent with no access. The owner only, as approving a computer is.
  const owner = (r: FastifyRequest) => {
    const s = session(r)
    if (s.role !== 'owner') fail(403, 'Only the owner adds an agent')
    return s
  }
  api.post('/admin/agents', async (r) => {
    const s = owner(r),
      b = z.object({ request: z.string().uuid() }).strict().parse(r.body)
    const agent = tx(() => {
      const p =
        get(
          'SELECT p.* FROM agent_pairs p JOIN cli_hosts h ON h.id=p.host WHERE p.id=? AND p.tenant=? AND h.revoked=0 AND p.agent IS NULL AND p.expires>?',
          b.request,
          s.tenant,
          Date.now(),
        ) ?? fail(409, 'That request is not waiting')
      const id = p.again ? String(p.again) : 'agent_' + randomUUID()
      if (p.again) {
        if (!get('SELECT 1 FROM agents WHERE id=? AND revoked=0', id)) fail(409, 'That agent was removed')
        // Approving a new sign-in ends the one before.
        run('UPDATE agent_families SET ended=1 WHERE agent=?', id)
      } else run('INSERT INTO agents VALUES(?,?,?,?,?,0)', id, s.tenant, p.label, p.host, Date.now())
      run('UPDATE agent_pairs SET agent=? WHERE id=?', id, p.id)
      event(s.tenant, p.again ? 'Agent sign-in approved' : 'Agent added', id)
      return id
    })
    return { agent_id: agent }
  })

  // Refusing removes the request: the computer's next poll is told it is over.
  api.post('/admin/agents/refuse', async (r) => {
    const s = owner(r),
      b = z.object({ request: z.string().uuid() }).strict().parse(r.body)
    tx(() => {
      if (!run('DELETE FROM agent_pairs WHERE id=? AND tenant=? AND agent IS NULL AND expires>?', b.request, s.tenant, Date.now()).changes)
        fail(409, 'That request is not waiting')
      event(s.tenant, 'Agent pairing refused', b.request)
    })
    return { ok: true }
  })

  api.post('/v1/agents/token', async (r, reply) => {
    const code = z.object({ device_code: z.string().min(1).max(200) }).strict().parse(r.body).device_code,
      attempt = z.string().uuid().optional().parse(r.headers['idempotency-key']),
      fingerprint = digest(code)
    return tx(() => {
      run('DELETE FROM agent_receipts WHERE expires<=?', Date.now())
      if (attempt) {
        const receipt = get('SELECT * FROM agent_receipts WHERE code=? AND attempt=?', fingerprint, digest(attempt))
        if (receipt) {
          const f =
            get('SELECT * FROM agent_families WHERE id=? AND ended=0', receipt.family) ??
            fail(401, 'Agent access revoked')
          standing(r, f.agent)
          return open(receipt.sealed, 'agent-receipt/' + fingerprint)
        }
      }
      const p =
        get('SELECT * FROM agent_pairs WHERE code=? AND expires>?', fingerprint, Date.now()) ??
        fail(400, 'Expired pairing')
      if (computer(r)?.id !== p.host) fail(403, 'Requesting host required')
      if (!p.agent) {
        reply.code(428)
        return { code: 'authorization_pending' }
      }
      const a = standing(r, p.agent)
      run('DELETE FROM agent_pairs WHERE id=?', p.id)
      const family = randomUUID(),
        access = opaque(),
        refresh = opaque(),
        accessUntil = Date.now() + ACCESS_FOR,
        refreshUntil = Date.now() + REFRESH_FOR
      run('UPDATE agent_families SET ended=1 WHERE agent=?', a.id)
      run('INSERT INTO agent_families VALUES(?,?,?,?,?,?,0)', family, a.id, digest(access), accessUntil, digest(refresh), refreshUntil)
      actor(a.id)
      event(a.tenant, 'Agent signed in', a.id)
      const result = tokens(a.id, access, refresh, accessUntil, refreshUntil)
      if (attempt)
        run(
          'INSERT INTO agent_receipts VALUES(?,?,?,?,?)',
          fingerprint,
          digest(attempt),
          family,
          Date.now() + RECEIPT_FOR,
          seal(result, 'agent-receipt/' + fingerprint),
        )
      return result
    })
  })

  // Rotation is one transaction. A retired token presented again ends its own family: a stolen copy cannot run beside
  // the real one. The refusal is thrown after the transaction, which would otherwise undo the ending.
  api.post('/v1/agents/token/refresh', async (r) => {
    const presented = digest(z.object({ refresh_token: z.string().min(1).max(200) }).strict().parse(r.body).refresh_token)
    const result = tx(() => {
      const f = get('SELECT * FROM agent_families WHERE refresh=? AND ended=0 AND refresh_until>?', presented, Date.now())
      if (!f) {
        const old = get('SELECT family FROM agent_retired WHERE refresh=?', presented)
        const ended = old && get('SELECT agent FROM agent_families WHERE id=? AND ended=0', old.family)
        if (ended) {
          // Only the computer the agent is on can end its family this way.
          const a = standing(r, ended.agent)
          run('UPDATE agent_families SET ended=1 WHERE id=?', old.family)
          actor(a.id)
          event(a.tenant, 'Agent signed out: an old token was used again', a.id)
        }
        return null
      }
      const a = standing(r, f.agent),
        access = opaque(),
        refresh = opaque(),
        accessUntil = Date.now() + ACCESS_FOR,
        refreshUntil = Date.now() + REFRESH_FOR
      run('INSERT INTO agent_retired VALUES(?,?)', f.refresh, f.id)
      run(
        'UPDATE agent_families SET access=?,access_until=?,refresh=?,refresh_until=? WHERE id=?',
        digest(access),
        accessUntil,
        digest(refresh),
        refreshUntil,
        f.id,
      )
      return tokens(a.id, access, refresh, accessUntil, refreshUntil)
    })
    return result ?? fail(401, 'Refresh expired')
  })

  // One record per agent and target, switched off and never deleted: what was counted and which keys already sent a
  // write stay with it, however often the access is taken away and given again.
  return {
    // What waits for the owner. One that would sign an agent in again says which, and when it last got a token.
    waiting(tenant: string) {
      return (
        db
          .prepare(
            'SELECT p.id,p.label,h.label AS host,p.again,p.expires,(SELECT max(f.access_until) FROM agent_families f WHERE f.agent=p.again) AS used FROM agent_pairs p JOIN cli_hosts h ON h.id=p.host LEFT JOIN agents a ON a.id=p.again WHERE p.tenant=? AND p.agent IS NULL AND p.expires>? AND h.revoked=0 AND (p.again IS NULL OR a.revoked=0) ORDER BY p.expires,p.id',
          )
          .all(tenant, Date.now()) as Record<string, any>[]
      ).map((p) => ({
        request: String(p.id),
        agent: String(p.label),
        host: String(p.host),
        agent_id: p.again ? String(p.again) : null,
        last_token_at: p.used ? iso(Number(p.used) - ACCESS_FOR) : null,
        expires_at: iso(Number(p.expires)),
      }))
    },
    serviceGrant(agent: string, server: string) {
      return get("SELECT id,revision FROM agent_grants WHERE agent=? AND kind='service' AND target=? AND active=1", agent, server)
    },
    // Gives or takes away a connected service. Every change raises the revision. The caller holds the transaction.
    setService(tenant: string, agent: string, server: string, on: boolean) {
      if (
        !get(
          'SELECT 1 FROM agents a JOIN cli_hosts h ON h.id=a.host WHERE a.id=? AND a.tenant=? AND a.revoked=0 AND h.revoked=0',
          agent,
          tenant,
        )
      )
        fail(409, 'Choose an agent on a connected computer')
      run(
        "INSERT INTO agent_grants VALUES(?,?,?,'service',?,1,?) ON CONFLICT(agent,kind,target) DO UPDATE SET revision=revision+1,active=excluded.active",
        'agrant_' + randomUUID(),
        agent,
        tenant,
        server,
        Number(on),
      )
      return String(get("SELECT id FROM agent_grants WHERE agent=? AND kind='service' AND target=?", agent, server)!.id)
    },
    forgetService(server: string) {
      run("DELETE FROM agent_grants WHERE kind='service' AND target=?", server)
    },
    // The agent behind this request's bearer, or null when the bearer is not an agent's.
    authenticate(r: FastifyRequest) {
      const bearer = /^Bearer ([A-Za-z0-9_-]+)$/.exec(r.headers.authorization || '')?.[1]
      const f = bearer ? get('SELECT * FROM agent_families WHERE access=?', digest(bearer)) : undefined
      if (!f) return null
      if (f.ended || Number(f.access_until) <= Date.now()) fail(401, 'Device access expired')
      const a = standing(r, f.agent)
      limit(r, a.id)
      actor(a.id)
      return {
        id: String(a.id),
        tenant: String(a.tenant),
        label: String(a.label),
        host: String(a.host),
        family: String(f.id),
        accessUntil: Number(f.access_until),
      }
    },
    revoke(a: { id: string; tenant: string }) {
      tx(() => {
        run('UPDATE agents SET revoked=1 WHERE id=?', a.id)
        run('UPDATE agent_families SET ended=1 WHERE agent=?', a.id)
        event(a.tenant, 'Agent removed', a.id)
      })
    },
  }
}

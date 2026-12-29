// Agent calls to a connected HTTP API: the broker attaches the key, sends exactly the path the rules matched, and holds a
// call the rules ask about until the owner approves it. The key is never part of an answer.
import { createHash, randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { approvalReason } from './approval-reason.ts'
import { decide, methods, type Rule } from './http-api-rules.ts'
import { Refusal } from './refusal.ts'
import { canonical } from './request-digest.ts'

type Deps = {
  session: (r: FastifyRequest) => { tenant: string; role: string }
  seal: (value: unknown, context: string) => string
  open: (value: string, context: string) => unknown
  event: (tenant: string, action: string, subject: string) => void
  tx: <T>(f: () => T) => T
  grant: (r: FastifyRequest) => Record<string, any>
  paused: (tenant: string) => boolean
  // `still` runs once the destination is resolved, with no wait between it and the send; what it throws stops the send.
  outbound: (url: URL, init: RequestInit, still: () => void) => Promise<Response>
}

export const REQUEST_MAX = 256 * 1024
export const ANSWER_MAX = 1024 * 1024
const APPROVED_FOR = 3600000
const PENDING_FOR = 86400000
const PENDING_MAX = 20

// What a query may be written with. It is sent as given and shown to the owner as given.
const query = z.string().max(4000).regex(/^[A-Za-z0-9\-._~!$&'()*+,;=:@/?%]*$/)
// An agent chooses how its body reads and what it wants back, and no other header: none can carry a second credential.
// No space at either end, which sending would drop: the owner reads exactly what is sent.
const header = z.string().max(200).regex(/^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/, 'A header is printable characters')
const headers = z.object({ 'content-type': header, accept: header }).partial().strict()
const call = z
  .object({
    method: z.enum(methods),
    path: z.string().max(2000),
    query: query.optional(),
    headers: headers.optional(),
    // Text that encodes to the bytes it reads as.
    body: z.string().max(REQUEST_MAX).refine((b) => b.isWellFormed(), 'A body is well-formed text').optional(),
    idempotency_key: z.string().min(1).max(200),
    reason: z.string().max(2000).optional(),
  })
  .strict()
type Request = Omit<z.infer<typeof call>, 'idempotency_key' | 'reason'>
// Response headers an agent needs to read an answer. Cookies, redirects and authentication challenges are not passed on.
const passed = /^(content-type|etag|last-modified|retry-after|link|x-ratelimit-[a-z-]+|ratelimit-[a-z-]+|x-request-id)$/

export function httpApiCalls(api: FastifyInstance, db: DatabaseSync, deps: Deps) {
  const { session, seal, open, event, tx, grant, paused, outbound } = deps
  db.exec(`CREATE TABLE IF NOT EXISTS http_api_calls(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,grant_id TEXT NOT NULL,api TEXT NOT NULL,idem TEXT NOT NULL,hash TEXT NOT NULL,request TEXT NOT NULL,state TEXT NOT NULL,created INTEGER NOT NULL,decided INTEGER,sent INTEGER,status INTEGER,UNIQUE(grant_id,idem))`)
  // A call that was on its way when the broker stopped has no known outcome, and is not sent again.
  db.exec("UPDATE http_api_calls SET state='unknown' WHERE state='sending'")

  const bound =
    'SELECT 1 FROM grants g JOIN host_grants hg ON hg.grant_id=g.id JOIN cli_hosts h ON h.id=hg.host WHERE g.id=? AND g.tenant=? AND g.active=1 AND h.revoked=0'
  // A copied token alone calls nothing: the agent access has to be bound to a connected computer.
  function agent(r: FastifyRequest) {
    const g = grant(r)
    if (!db.prepare(bound).get(g.id, g.tenant)) throw new Refusal(403, 'HTTP APIs need agent access bound to a connected computer')
    if (paused(g.tenant)) throw new Refusal(403, 'Access is paused')
    return g
  }
  const expire = () => {
    const t = Date.now()
    db.prepare("UPDATE http_api_calls SET state='expired' WHERE state='pending' AND created<=?").run(t - PENDING_FOR)
    db.prepare("UPDATE http_api_calls SET state='expired' WHERE state='approved' AND decided<=?").run(t - APPROVED_FOR)
  }
  const given = (g: Record<string, any>, id: string) => {
    const row = db
      .prepare('SELECT a.* FROM http_apis a JOIN http_api_grants m ON m.api=a.id WHERE a.id=? AND a.tenant=? AND m.grant_id=?')
      .get(id, g.tenant, g.id) as Record<string, any> | undefined
    if (!row) throw new Refusal(403, 'This API is not granted to this agent access')
    return row
  }
  const ruling = (row: Record<string, any>, request: Request) => {
    const verdict = decide(JSON.parse(String(row.rules)) as Rule[], request.method, request.path)
    if (verdict === 'refuse') throw new Refusal(403, 'No rule allows this call')
    return verdict
  }

  // The rules matched this path and the owner reads this query: a URL that would spell either differently is refused.
  function address(row: Record<string, any>, request: Request) {
    const url = new URL(String(row.origin) + request.path + (request.query ? '?' + request.query : ''))
    if (url.pathname !== request.path || url.search !== (request.query ? '?' + request.query : ''))
      throw new Refusal(403, 'That path or query cannot be sent as written; percent-encode it')
    return url
  }

  async function send(row: Record<string, any>, url: URL, request: Request, still: () => void) {
    const auth = JSON.parse(String(row.auth)) as { type: string; name?: string; username?: string }
    const secret = String(open(String(row.secret), String(row.id)))
    const sent = new Headers(request.headers as Record<string, string> | undefined)
    const credential =
      auth.type === 'bearer' ? 'Bearer ' + secret : auth.type === 'basic' ? 'Basic ' + Buffer.from(auth.username + ':' + secret).toString('base64') : secret
    sent.set(auth.type === 'header' ? auth.name! : 'authorization', credential)
    // Not to be compressed: what comes back is checked for the key as it reads.
    sent.set('accept-encoding', 'identity')
    const res = await outbound(
      url,
      { method: request.method, headers: sent, body: request.body, redirect: 'manual', signal: AbortSignal.timeout(30000) },
      still,
    )
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of (res.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length
      if (size > ANSWER_MAX) return { status: res.status, withheld: 'The answer is larger than 1 MiB' }
      chunks.push(Buffer.from(chunk))
    }
    const body = Buffer.concat(chunks)
    const answered = Object.fromEntries([...res.headers].filter(([name]) => passed.test(name)))
    // An API that repeats the key back would hand it to the agent.
    // Each value as it is, not as a serialization would spell it.
    const spoken = [body.toString('latin1'), ...Object.values(answered)]
    if ([secret, credential.replace(/^(Bearer|Basic) /, '')].some((s) => spoken.some((text) => text.includes(s))))
      return { status: res.status, withheld: 'The answer repeated the key' }
    return { status: res.status, headers: answered, body: body.toString('base64') }
  }

  // The calls waiting for this workspace's owner, each with exactly what would be sent.
  const pending = (tenant: string) => {
    expire()
    return db
      .prepare(
        "SELECT c.id,c.hash,c.request,c.created,a.label AS api,a.origin,g.label AS agent FROM http_api_calls c JOIN http_apis a ON a.id=c.api JOIN grants g ON g.id=c.grant_id JOIN http_api_grants m ON m.grant_id=c.grant_id AND m.api=c.api WHERE c.tenant=? AND c.state='pending' AND g.active=1 ORDER BY c.created,c.id",
      )
      .all(tenant)
      .map(({ request, ...row }) => ({
        ...(open(String(request), String(row.id)) as Request & { reason?: string }),
        ...(row as { id: string; hash: string; created: number; api: string; origin: string; agent: string }),
      }))
  }

  api.get('/v1/apis', async (r) => {
    const g = agent(r)
    return db
      .prepare('SELECT a.id,a.label,a.origin,a.rules FROM http_apis a JOIN http_api_grants m ON m.api=a.id WHERE m.grant_id=? AND a.tenant=? ORDER BY a.label,a.id')
      .all(g.id, g.tenant)
      .map((row) => ({ ...row, rules: JSON.parse(String(row.rules)) }))
  })

  api.post('/v1/apis/:id/calls', { bodyLimit: REQUEST_MAX * 2 }, async (r, reply) => {
    const g = agent(r),
      id = (r.params as { id: string }).id,
      { idempotency_key, reason, ...request } = call.parse(r.body)
    if (request.body !== undefined && ['GET', 'HEAD'].includes(request.method)) throw new Refusal(400, 'GET and HEAD carry no body')
    expire()
    const row = given(g, id)
    const hash = createHash('sha256').update(canonical([id, request])).digest('hex')
    const find = () =>
      db.prepare('SELECT * FROM http_api_calls WHERE grant_id=? AND idem=?').get(g.id, idempotency_key) as Record<string, any> | undefined
    let held = find()
    if (held && held.hash !== hash) throw new Refusal(409, 'This key was used for another request')
    const asks = ruling(row, request) === 'ask'
    // Before anything is recorded or the owner is asked.
    const url = address(row, request)
    // The key's own header is not one the agent or this broker also writes: one would replace the other.
    const auth = JSON.parse(String(row.auth)) as { type: string; name?: string }
    if (auth.type === 'header' && /^(content-type|accept|accept-encoding)$/i.test(auth.name!))
      throw new Refusal(409, 'This API sends its key in a header a call also uses; the owner has to connect it again')
    if (!held) {
      if (asks && Number(db.prepare("SELECT count(*) AS n FROM http_api_calls WHERE grant_id=? AND state='pending'").get(g.id)!.n) >= PENDING_MAX)
        throw new Refusal(429, 'Too many calls wait for the owner')
      const callId = 'apicall_' + randomUUID()
      // Checked before anything is recorded: a call without a reason never reaches the owner.
      const why = asks ? approvalReason(reason) : undefined
      tx(() => {
        db.prepare('INSERT INTO http_api_calls VALUES(?,?,?,?,?,?,?,?,?,NULL,NULL,NULL)').run(
          callId, g.tenant, g.id, id, idempotency_key, hash, seal({ ...request, reason: why }, callId), asks ? 'pending' : 'new', Date.now(),
        )
        if (asks) event(g.tenant, 'HTTP API call asked for', callId)
      })
      held = find()!
    }
    const callId = String(held.id)
    const done = (state: string) => ({ call_id: callId, state })
    if (held.state === 'pending') return reply.code(202).send(done('pending'))
    // A rule that has become a question since this call was recorded applies to it too.
    if (held.state === 'new' && asks) {
      const why = approvalReason(reason)
      tx(() => {
        db.prepare("UPDATE http_api_calls SET state='pending',request=? WHERE id=? AND state='new'").run(seal({ ...request, reason: why }, callId), callId)
      })
      return reply.code(202).send(done('pending'))
    }
    if (held.state !== 'approved' && held.state !== 'new') return { ...done(String(held.state)), ...(held.status ? { status: held.status } : {}) }
    // Claimed once: whatever allowed the call is as it was read above, with no wait in between.
    const claimed = tx(
      () => db.prepare("UPDATE http_api_calls SET state='sending',sent=? WHERE id=? AND state=?").run(Date.now(), callId, String(held!.state)).changes,
    )
    if (!claimed) return done(String(find()!.state))
    let answer: Awaited<ReturnType<typeof send>> | undefined
    let stopped: unknown
    // Resolving the address takes time: access, the pause and the API's own settings are read again before the send.
    const still = () => {
      try {
        const now = agent(r)
        if (given(now, id).revision !== row.revision) throw new Refusal(409, 'The API changed: ask again')
      } catch (error) {
        stopped = error
        throw error
      }
    }
    try {
      answer = await send(row, url, request, still)
    } catch {
      // It may have reached the API, so it is not sent again.
    }
    if (stopped) {
      tx(() => {
        db.prepare("UPDATE http_api_calls SET state='refused' WHERE id=?").run(callId)
        event(g.tenant, 'HTTP API call refused', callId)
      })
      throw stopped
    }
    const state = answer ? 'answered' : 'unknown'
    tx(() => {
      db.prepare('UPDATE http_api_calls SET state=?,status=? WHERE id=?').run(state, answer?.status ?? null, callId)
      event(g.tenant, 'HTTP API call ' + state, callId)
    })
    return { ...done(state), ...answer }
  })

  const owner = (r: FastifyRequest) => {
    const s = session(r)
    if (s.role !== 'owner') throw new Refusal(403, 'Only the owner manages HTTP APIs')
    return s.tenant
  }
  api.post('/admin/apis/:id/grants', async (r) => {
    const tenant = owner(r),
      id = (r.params as { id: string }).id,
      b = z.object({ grant_ids: z.array(z.string().min(1).max(100)).max(100) }).strict().parse(r.body)
    if (!db.prepare('SELECT 1 FROM http_apis WHERE tenant=? AND id=?').get(tenant, id)) throw new Refusal(404, 'HTTP API unavailable')
    tx(() => {
      for (const g of b.grant_ids)
        if (!db.prepare(bound).get(g, tenant)) throw new Refusal(409, 'Choose agent access that is bound to a connected computer')
      db.prepare('DELETE FROM http_api_grants WHERE api=?').run(id)
      for (const g of new Set(b.grant_ids)) db.prepare('INSERT INTO http_api_grants VALUES(?,?)').run(g, id)
      event(tenant, 'HTTP API access changed', id)
    })
    return { ok: true }
  })

  for (const [verb, state, action] of [
    ['approve', 'approved', 'HTTP API call approved'],
    ['deny', 'denied', 'HTTP API call denied'],
  ] as const)
    api.post('/admin/apis/calls/:id/' + verb, async (r) => {
      const tenant = owner(r),
        id = (r.params as { id: string }).id,
        b = z.object({ shown_sha256: z.string().length(64) }).strict().parse(r.body)
      expire()
      tx(() => {
        // The hash covers the API and the exact request the owner was shown.
        if (
          !db
            .prepare("UPDATE http_api_calls SET state=?,decided=? WHERE id=? AND tenant=? AND hash=? AND state='pending'")
            .run(state, Date.now(), id, tenant, b.shown_sha256).changes
        )
          throw new Refusal(409, 'Approval unavailable')
        event(tenant, action, id)
      })
      return { ok: true }
    })
  return { pending }
}

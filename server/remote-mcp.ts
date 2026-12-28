// Remote MCP servers the owner connects: discovery, OAuth sign-in, token custody, a snapshot of the tools each one
// offers, and calls to the tools the owner has given an agent access. The tables are its own, so an earlier release
// opens the vault as before.
import type { DatabaseSync } from 'node:sqlite'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { canonical } from './request-digest.ts'
import { Refusal } from './refusal.ts'
import { approvalReason } from './approval-reason.ts'
import { handoffPage, stoppedPage } from './mcp-handoff-page.ts'
import { LARGE, spendLedger, type Budget } from './spend.ts'
import { quote, STALE_AFTER, tables } from './spend-prices.ts'

// A request to an address the broker has resolved and checked. It never follows a redirect.
export type Outbound = (url: URL, init: RequestInit) => Promise<Response>
type Deps = {
  origin: string
  outbound: Outbound
  session: (r: FastifyRequest) => { tenant: string; token: string; role: string }
  seal: (value: unknown, context: string) => string
  open: (value: string, context: string) => any
  event: (tenant: string, action: string, subject: string) => void
  tx: <T>(fn: () => T) => T
  version: string
  // The agent's proof: the access token, its computer and its issuer, all still good.
  grant: (r: FastifyRequest) => Record<string, any>
  paused: (tenant: string) => boolean
}
type Secret = {
  client_id: string
  client_secret?: string
  token_endpoint: string
  resource: string
  access_token: string
  refresh_token?: string
  expires?: number
}
export type Tool = {
  name: string
  description: string
  digest: string
  read_only: boolean
  input_schema: unknown
}

const PROTOCOL = '2025-06-18'
const ANSWER_MAX = 1048576
const TOOLS_MAX = 200
const PAGES_MAX = 20
// A tool answer may hold an image; the tool list may not be that large.
const RESULT_MAX = 8 * 1048576
// A call is checked against a tool list no older than this.
const SNAPSHOT_AGE = 600000
// A sign-in finished in another browser is carried back by a code that lasts this long.
const HANDOFF_FOR = 120000
// An approval not used within this long, and a request nobody decided, are over.
const APPROVED_FOR = 3600000
const PENDING_FOR = 86400000
const PENDING_MAX = 20

const fail = (status: number, message: string): never => {
  throw new Refusal(status, message)
}
const random = () => createHash('sha256').update(randomUUID() + randomUUID()).digest('base64url')
const hashed = (v: string) => createHash('sha256').update(v).digest('hex')

function secureUrl(value: string, what: string) {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return fail(422, what + ' is not an address')
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash)
    fail(422, what + ' must be an https address without a user name or fragment')
  return url
}

async function text(res: Response, max = ANSWER_MAX) {
  const reader = res.body?.getReader(),
    chunks: Buffer[] = []
  let size = 0
  if (reader)
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.length
      if (size > max) {
        await reader.cancel()
        fail(422, 'The server answered with too much')
      }
      chunks.push(Buffer.from(part.value))
    }
  return Buffer.concat(chunks).toString('utf8')
}
async function json(res: Response, what: string, max?: number): Promise<any> {
  try {
    return JSON.parse(await text(res, max))
  } catch (error) {
    if (error instanceof Refusal) throw error
    return fail(422, what + ' was not readable')
  }
}

// One JSON-RPC answer, from a JSON body or from the event stream a Streamable HTTP server may use instead.
async function answer(res: Response, id: number, max = ANSWER_MAX) {
  if (!res.headers.get('content-type')?.startsWith('text/event-stream'))
    return json(res, 'The MCP answer', max)
  const reader = res.body?.getReader()
  const decoder = new TextDecoder()
  let line = '',
    data: string[] = [],
    // A line ends with CR, LF or CRLF, and a chunk may end between the two.
    afterCr = false,
    size = 0
  if (reader)
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.length
      if (size > max) {
        await reader.cancel()
        fail(422, 'The server answered with too much')
      }
      for (const c of decoder.decode(part.value, { stream: true })) {
        const paired = afterCr && c === '\n'
        afterCr = c === '\r'
        if (paired) continue
        if (c !== '\r' && c !== '\n') {
          line += c
          continue
        }
        if (line) {
          if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
          line = ''
          continue
        }
        // An empty line ends one event.
        let message: any
        try {
          message = JSON.parse(data.join('\n'))
        } catch {
          message = undefined
        }
        data = []
        if (message?.id === id) {
          await reader.cancel()
          return message
        }
      }
    }
  return fail(422, 'The MCP server ended without an answer')
}

export function remoteMcp(api: FastifyInstance, db: DatabaseSync, deps: Deps) {
  const { origin, outbound, session, seal, open, event, tx, grant, paused } = deps
  db.exec(`CREATE TABLE IF NOT EXISTS mcp_servers(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,label TEXT NOT NULL,url TEXT NOT NULL,secret TEXT NOT NULL,tools TEXT NOT NULL,listed INTEGER,created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mcp_states(id TEXT PRIMARY KEY,session TEXT NOT NULL,tenant TEXT NOT NULL,expires INTEGER NOT NULL,envelope TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mcp_handoffs(id TEXT PRIMARY KEY,state TEXT NOT NULL,expires INTEGER NOT NULL,envelope TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mcp_grants(grant_id TEXT NOT NULL,server TEXT NOT NULL,tool TEXT NOT NULL,digest TEXT NOT NULL,ask INTEGER NOT NULL,daily_cap INTEGER NOT NULL,PRIMARY KEY(grant_id,server,tool));
    CREATE TABLE IF NOT EXISTS mcp_calls(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,grant_id TEXT NOT NULL,server TEXT NOT NULL,tool TEXT NOT NULL,idem TEXT NOT NULL,hash TEXT NOT NULL,arguments TEXT NOT NULL,state TEXT NOT NULL,created INTEGER NOT NULL,decided INTEGER,sent INTEGER,UNIQUE(grant_id,idem));
    CREATE TABLE IF NOT EXISTS mcp_asks(grant_id TEXT NOT NULL,server TEXT NOT NULL,state TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(grant_id,server));
    CREATE TABLE IF NOT EXISTS mcp_call_reasons(call TEXT PRIMARY KEY,reason TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mcp_call_keys(grant_id TEXT NOT NULL,idem TEXT NOT NULL,call TEXT NOT NULL,PRIMARY KEY(grant_id,idem));
    CREATE TABLE IF NOT EXISTS mcp_budget_asks(grant_id TEXT NOT NULL,server TEXT NOT NULL,amount_microusd INTEGER,state TEXT NOT NULL,created INTEGER NOT NULL,decided INTEGER,PRIMARY KEY(grant_id,server))`)
  const spend = spendLedger(db)
  // A call that was on its way when the broker stopped has no known outcome. Its reservation stays.
  db.exec("UPDATE mcp_calls SET state='unknown' WHERE state='sending'")
  const callback = origin + '/api/oauth/mcp/callback'
  const clientDocument = origin + '/api/oauth/mcp/client.json'

  const owner = (r: FastifyRequest) => {
    const s = session(r)
    if (s.role !== 'owner') fail(403, 'Only the owner manages remote MCP servers')
    return s
  }
  const mine = (tenant: string, id: string) =>
    (db.prepare('SELECT * FROM mcp_servers WHERE tenant=? AND id=?').get(tenant, id) as
      | Record<string, any>
      | undefined) ?? fail(404, 'Remote MCP server unavailable')

  const send = async (url: URL, init: RequestInit, wait = 15000) => {
    const res = await outbound(url, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(wait),
    })
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel()
      fail(422, 'The server redirected, which is not followed')
    }
    return res
  }
  // The first of these addresses that holds a metadata document.
  async function document(urls: string[], what: string) {
    for (const url of new Set(urls)) {
      const res = await send(secureUrl(url, what), { headers: { Accept: 'application/json' } })
      if (res.ok) return json(res, what)
      await res.body?.cancel()
    }
    return fail(422, what + ' was not found')
  }
  const wellKnown = (base: URL, name: string) => {
    const path = base.pathname.replace(/\/$/, '')
    return [base.origin + '/.well-known/' + name + path, base.origin + '/.well-known/' + name]
  }

  // Which authorization server protects the endpoint, and where its endpoints are.
  async function discover(endpoint: URL) {
    const probe = await send(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify(initialize),
    })
    await probe.body?.cancel()
    if (probe.status !== 401) fail(422, 'The server did not ask for a sign-in')
    const named = /resource_metadata="([^"]+)"/.exec(probe.headers.get('www-authenticate') ?? '')
    const resource = z
      .object({
        resource: z.string().max(2000),
        authorization_servers: z.array(z.string().max(2000)).min(1),
        scopes_supported: z.array(z.string().max(200)).max(50).optional(),
      })
      .parse(
        await document(
          named ? [named[1]] : wellKnown(endpoint, 'oauth-protected-resource'),
          'The resource metadata',
        ),
      )
    // The token is asked for this endpoint only: a document naming another resource is refused.
    const protectedUrl = secureUrl(resource.resource, 'The protected resource')
    const prefix = protectedUrl.pathname.replace(/\/$/, '') + '/'
    if (protectedUrl.origin !== endpoint.origin || !(endpoint.pathname + '/').startsWith(prefix))
      fail(422, 'The resource metadata names another resource')
    const issuer = secureUrl(resource.authorization_servers[0], 'The authorization server')
    const issuerName = resource.authorization_servers[0]
    const server = z
      .object({
        issuer: z.string(),
        authorization_endpoint: z.string(),
        token_endpoint: z.string(),
        registration_endpoint: z.string().optional(),
        code_challenge_methods_supported: z.array(z.string()),
        scopes_supported: z.array(z.string()).optional(),
        client_id_metadata_document_supported: z.boolean().optional(),
        authorization_response_iss_parameter_supported: z.boolean().optional(),
      })
      .parse(
        await document(
          [
            ...wellKnown(issuer, 'oauth-authorization-server'),
            ...wellKnown(issuer, 'openid-configuration'),
            issuer.href.replace(/\/$/, '') + '/.well-known/openid-configuration',
          ],
          'The authorization server metadata',
        ),
      )
    if (server.issuer !== issuerName) fail(422, 'The authorization server names another issuer')
    if (!server.code_challenge_methods_supported.includes('S256'))
      fail(422, 'The authorization server does not support S256')
    const scopes = new Set(resource.scopes_supported ?? [])
    if (server.scopes_supported?.includes('offline_access')) scopes.add('offline_access')
    return { resource: resource.resource, server, scope: [...scopes].join(' ') }
  }

  // A published client document where the server reads one, else registration with the server.
  async function client(server: Awaited<ReturnType<typeof discover>>['server']) {
    if (server.client_id_metadata_document_supported && origin.startsWith('https:'))
      return { client_id: clientDocument }
    if (!server.registration_endpoint)
      fail(422, 'The authorization server offers no way to register')
    const res = await send(secureUrl(server.registration_endpoint!, 'The registration endpoint'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(metadata()),
    })
    if (!res.ok) {
      await res.body?.cancel()
      fail(422, 'The authorization server refused registration')
    }
    return z
      .object({
        client_id: z.string().min(1).max(2000),
        client_secret: z.string().min(1).max(2000).optional(),
      })
      .parse(await json(res, 'The registration answer'))
  }
  const metadata = () => ({
    client_name: 'OpenPassword',
    redirect_uris: [callback],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  })

  async function token(
    held: Pick<Secret, 'client_id' | 'client_secret' | 'token_endpoint' | 'resource'>,
    fields: Record<string, string>,
  ) {
    const res = await send(secureUrl(held.token_endpoint, 'The token endpoint'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({
        ...fields,
        client_id: held.client_id,
        ...(held.client_secret ? { client_secret: held.client_secret } : {}),
        resource: held.resource,
      }).toString(),
    })
    if (!res.ok) {
      await res.body?.cancel()
      fail(422, 'The authorization server refused the token request')
    }
    const t = z
      .object({
        access_token: z.string().min(1).max(20000),
        token_type: z.string().regex(/^bearer$/i),
        refresh_token: z.string().min(1).max(20000).optional(),
        expires_in: z.number().positive().max(315360000).optional(),
      })
      .parse(await json(res, 'The token answer'))
    return {
      access_token: t.access_token,
      refresh_token: t.refresh_token,
      expires: t.expires_in ? Date.now() + t.expires_in * 1000 : undefined,
    }
  }

  // One refresh at a time for each server: a rotating refresh token is good for one use.
  const refreshing = new Map<string, Promise<string>>()
  function refresh(id: string) {
    let pending = refreshing.get(id)
    if (pending) return pending
    pending = (async () => {
      const row = db.prepare('SELECT secret FROM mcp_servers WHERE id=?').get(id)
      if (!row) fail(404, 'Remote MCP server unavailable')
      const held: Secret = open(String(row!.secret), id)
      if (!held.refresh_token) fail(409, 'Sign in to this server again')
      const next = await token(held, {
        grant_type: 'refresh_token',
        refresh_token: held.refresh_token!,
      })
      // Stored before the new access token is used.
      const kept = { ...held, ...next, refresh_token: next.refresh_token ?? held.refresh_token }
      if (!db.prepare('UPDATE mcp_servers SET secret=? WHERE id=?').run(seal(kept, id), id).changes)
        fail(409, 'Remote MCP server removed')
      return kept.access_token
    })().finally(() => refreshing.delete(id))
    refreshing.set(id, pending)
    return pending
  }

  const initialize = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: 'openpassword', version: deps.version },
    },
  }

  // An initialized session with the server, or that it refused the access token.
  async function connect(endpoint: URL, access: string) {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer ' + access,
    }
    const post = (body: object, wait?: number) =>
      send(endpoint, { method: 'POST', headers: { ...headers }, body: JSON.stringify(body) }, wait)
    const call = async (body: { id: number }) => {
      const res = await post(body)
      if (res.status === 401) {
        await res.body?.cancel()
        return 'unauthorized' as const
      }
      if (!res.ok) {
        await res.body?.cancel()
        fail(422, 'The MCP server answered ' + res.status)
      }
      const session = res.headers.get('mcp-session-id')
      if (session) headers['Mcp-Session-Id'] = session
      const message = await answer(res, body.id)
      if (message?.id !== body.id || !message.result) fail(422, 'The MCP server refused the request')
      return { result: message.result }
    }
    const started = await call(initialize)
    if (started === 'unauthorized') return started
    headers['MCP-Protocol-Version'] = z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .parse(started.result.protocolVersion)
    const noted = await post({ jsonrpc: '2.0', method: 'notifications/initialized' })
    await noted.body?.cancel()
    return { post, call }
  }

  async function listTools(endpoint: URL, access: string): Promise<Tool[] | 'unauthorized'> {
    const opened = await connect(endpoint, access)
    if (opened === 'unauthorized') return opened
    const { call } = opened
    const tools = new Map<string, Tool>()
    let cursor: string | undefined
    for (let page = 0; page < PAGES_MAX; page++) {
      const listed = await call({
        jsonrpc: '2.0',
        id: page + 2,
        method: 'tools/list',
        params: cursor ? { cursor } : {},
      } as { id: number })
      if (listed === 'unauthorized') return listed
      const b = z
        .object({
          tools: z.array(
            z.looseObject({
              name: z.string().regex(/^[A-Za-z0-9_./-]{1,128}$/),
              description: z.string().optional(),
              inputSchema: z.unknown(),
              outputSchema: z.unknown().optional(),
              annotations: z.looseObject({ readOnlyHint: z.boolean().optional() }).optional(),
            }),
          ),
          nextCursor: z.string().max(2000).optional(),
        })
        .parse(listed.result)
      for (const t of b.tools) {
        // Two tools under one name would let the second one pass under the first one's grant.
        if (tools.has(t.name)) fail(422, 'The MCP server lists one tool name twice')
        const description = t.description ?? ''
        tools.set(t.name, {
          name: t.name,
          description,
          // What a model reads about the tool and what it accepts: a change to any of it is a different tool.
          digest: hashed(
            canonical({
              name: t.name,
              description,
              inputSchema: t.inputSchema ?? null,
              outputSchema: t.outputSchema ?? null,
              annotations: t.annotations ?? null,
            }),
          ),
          read_only: t.annotations?.readOnlyHint === true,
          input_schema: t.inputSchema ?? { type: 'object' },
        })
        if (tools.size > TOOLS_MAX) fail(422, 'The MCP server lists more than ' + TOOLS_MAX + ' tools')
      }
      cursor = b.nextCursor
      if (!cursor) return [...tools.values()]
    }
    return fail(422, 'The MCP tool list does not end')
  }

  // Reads the tools again and stores them. An access token past its time, or refused, is renewed once.
  async function snapshot(id: string) {
    const row = db.prepare('SELECT url,secret FROM mcp_servers WHERE id=?').get(id)
    if (!row) fail(404, 'Remote MCP server unavailable')
    const endpoint = secureUrl(String(row!.url), 'The server'),
      held: Secret = open(String(row!.secret), id)
    const stale = !!held.expires && held.expires <= Date.now() + 60000
    let tools = await listTools(endpoint, stale ? await refresh(id) : held.access_token)
    // A token just renewed and still refused is not renewed again.
    if (tools === 'unauthorized' && !stale) tools = await listTools(endpoint, await refresh(id))
    if (tools === 'unauthorized') return fail(409, 'The server refused the sign-in')
    db.prepare('UPDATE mcp_servers SET tools=?,listed=? WHERE id=?').run(
      JSON.stringify(tools),
      Date.now(),
      id,
    )
    return tools
  }

  const day = () => new Date().setUTCHours(0, 0, 0, 0)
  const used = (grantId: string, server: string, tool: string) =>
    Number(
      db
        .prepare('SELECT count(*) AS n FROM mcp_calls WHERE grant_id=? AND server=? AND tool=? AND sent>=?')
        .get(grantId, server, tool, day())!.n,
    )
  const toolsOf = (row: Record<string, any>) => JSON.parse(String(row.tools)) as Tool[]
  function expire() {
    const t = Date.now()
    db.prepare("UPDATE mcp_calls SET state='expired' WHERE state='pending' AND created<=?").run(t - PENDING_FOR)
    db.prepare("UPDATE mcp_calls SET state='expired' WHERE state='approved' AND decided<=?").run(t - APPROVED_FOR)
  }
  // The agent access may be used from an enrolled computer only: a copied token alone calls nothing.
  function agent(r: FastifyRequest) {
    const g = grant(r)
    if (
      !db
        .prepare(
          'SELECT 1 FROM host_grants hg JOIN cli_hosts h ON h.id=hg.host WHERE hg.grant_id=? AND h.revoked=0',
        )
        .get(g.id)
    )
      fail(403, 'Remote MCP tools need agent access bound to a connected computer')
    if (paused(g.tenant)) fail(403, 'Access is paused')
    return g
  }
  // What the owner gave, if the tool the server offers now is still the one that was given.
  function granted(g: Record<string, any>, server: string, tool: string) {
    const row = mine(g.tenant, server)
    const given =
      (db
        .prepare('SELECT * FROM mcp_grants WHERE grant_id=? AND server=? AND tool=?')
        .get(g.id, server, tool) as Record<string, any> | undefined) ??
      fail(403, 'This tool is not granted to this agent access')
    const current = toolsOf(row).find((t) => t.name === tool)
    if (current?.digest !== given.digest)
      fail(409, 'The tool has changed since the owner allowed it: the owner has to allow it again')
    return { row, given }
  }

  // Under a live budget a priced call runs without asking and an unpriced one asks. A budget that has ended leaves only
  // calls that cost nothing running unasked. With no budget the grant says.
  function terms(grantId: string, server: string, url: string, tool: string, args: Record<string, unknown>, ask: unknown) {
    const budget = spend.latest(grantId, server),
      price = quote(url, tool, args, spend.rate(server), Date.now())
    if (!budget) return { budget: undefined, price, ask: !!ask }
    if (spend.live(budget)) return { budget, price, ask: price === null }
    return { budget: undefined, price, ask: !price || price.amount > 0 }
  }

  api.get('/v1/mcp/tools', async (r) => {
    const g = agent(r)
    const given = db
      .prepare(
        'SELECT m.*,s.label,s.tools FROM mcp_grants m JOIN mcp_servers s ON s.id=m.server WHERE m.grant_id=? AND s.tenant=? ORDER BY s.label,m.server,m.tool',
      )
      .all(g.id, g.tenant) as Record<string, any>[]
    return given.flatMap((m) => {
      const tool = toolsOf(m).find((t) => t.name === m.tool && t.digest === m.digest)
      return tool
        ? [
            {
              server_id: String(m.server),
              server: String(m.label),
              name: tool.name,
              description: tool.description,
              input_schema: tool.input_schema,
              ask: !!m.ask,
              // Under a budget the price of the call decides, not the tool.
              ...(spend.live(spend.latest(g.id, String(m.server))) ? { budgeted: true } : {}),
              remaining_today: Math.max(0, Number(m.daily_cap) - used(g.id, String(m.server), tool.name)),
            },
          ]
        : []
    })
  })

  // A session ready for one call, on a tool list recent enough, with an access token the server takes.
  async function ready(row: Record<string, any>) {
    const id = String(row.id)
    if (!row.listed || Number(row.listed) <= Date.now() - SNAPSHOT_AGE) await snapshot(id)
    const fresh = db.prepare('SELECT url,secret FROM mcp_servers WHERE id=?').get(id)
    if (!fresh) fail(404, 'Remote MCP server unavailable')
    const endpoint = secureUrl(String(fresh!.url), 'The server'),
      held: Secret = open(String(fresh!.secret), id),
      stale = !!held.expires && held.expires <= Date.now() + 60000
    let access = stale ? await refresh(id) : held.access_token
    let opened = await connect(endpoint, access)
    if (opened === 'unauthorized' && !stale) opened = await connect(endpoint, (access = await refresh(id)))
    if (opened === 'unauthorized') return fail(409, 'The server refused the sign-in')
    return { ...opened, access }
  }

  // Sends the call once. Whatever cannot be told for certain is 'unknown', and is not sent again.
  async function perform(
    session: Awaited<ReturnType<typeof ready>>,
    tool: string,
    args: unknown,
  ): Promise<{ state: 'confirmed' | 'failed' | 'unknown'; answered?: boolean; result?: unknown }> {
    try {
      const res = await session.post(
        { jsonrpc: '2.0', id: 100, method: 'tools/call', params: { name: tool, arguments: args } },
        180000,
      )
      if (!res.ok) {
        await res.body?.cancel()
        // The server refused the request itself. A timeout or a server failure may have come after the work.
        return { state: res.status >= 400 && res.status < 500 && res.status !== 408 ? 'failed' : 'unknown' }
      }
      const message = await answer(res, 100, RESULT_MAX)
      if (message?.id !== 100) return { state: 'unknown' }
      if (message.error) return { state: 'failed', answered: true }
      const b = z
        .looseObject({
          content: z.array(z.unknown()),
          structuredContent: z.unknown().optional(),
          isError: z.boolean().optional(),
        })
        .parse(message.result)
      const result = {
        content: b.content,
        ...(b.structuredContent === undefined ? {} : { structuredContent: b.structuredContent }),
        ...(b.isError ? { isError: true } : {}),
      }
      // A server that repeats the token back does not get it to the agent.
      if (JSON.stringify(result).includes(session.access)) return { state: b.isError ? 'failed' : 'confirmed', answered: true }
      return { state: b.isError ? 'failed' : 'confirmed', answered: true, result }
    } catch {
      return { state: 'unknown' }
    }
  }

  // An agent that was given the service's reference asks to use it. It learns the service's name and nothing else; the
  // tools are the owner's to give, on their own page. Asking again is the same request.
  api.post('/v1/mcp/access-requests', async (r, reply) => {
    const g = agent(r),
      b = z
        // budget_asked names a request for money already made, so that waiting for its answer does not make another.
        .object({ server_id: z.string().min(1).max(100), budget_microusd: z.number().int().min(1).max(LARGE).optional(), budget_asked: z.number().int().optional() })
        .strict()
        .parse(r.body),
      row = mine(g.tenant, b.server_id),
      server = String(row.id)
    const answer = (state: string) => {
      const budget = spend.latest(g.id, server)
      return {
        server_id: server,
        server: String(row.label),
        state,
        ...(state === 'allowed' && spend.live(budget) ? { budget: { cap_microusd: budget!.cap_microusd, used: spend.spent(budget!.id).used } } : {}),
      }
    }
    // A request's row is never deleted while its service stands, so that the one waiting for an earlier request learns it
    // was replaced.
    const money = () => db.prepare('SELECT state,created,decided FROM mcp_budget_asks WHERE grant_id=? AND server=?').get(g.id, server)
    // The request for money as it stands, for the one who waits for its answer.
    const asking = () => reply.code(202).send({ ...answer('waiting'), asked: Number(money()!.created) })
    if (b.budget_asked !== undefined) {
      const m = money()
      // created names the request: a later one for another amount takes its place.
      if (m && Number(m.created) !== b.budget_asked) return answer('superseded')
      if (m?.state === 'refused' && Number(m.decided) > Date.now() - PENDING_FOR) return answer('refused')
      if (m?.state === 'revoked') return answer('revoked')
      if (m?.state === 'waiting' && Number(m.created) > Date.now() - PENDING_FOR) return asking()
    }
    // Allowed means a call would be taken now: a tool that changed since the owner gave it does not count.
    const offered = new Set(toolsOf(row).map((t) => t.name + ' ' + t.digest))
    if (
      db
        .prepare('SELECT tool,digest FROM mcp_grants WHERE grant_id=? AND server=?')
        .all(g.id, server)
        .some((m) => offered.has(m.tool + ' ' + m.digest))
    ) {
      if (b.budget_microusd === undefined) return answer('allowed')
      // More money for an agent that already has its tools: a request of its own.
      return askForBudget(g.tenant, g.id, server, b.budget_microusd) === 'refused' ? answer('refused') : asking()
    }
    const asked = db.prepare('SELECT state,created FROM mcp_asks WHERE grant_id=? AND server=?').get(g.id, server)
    // A refusal stands for a day, and so does a request nobody has answered.
    const live = !!asked && Number(asked.created) > Date.now() - PENDING_FOR
    if (live && asked!.state === 'refused') return answer('refused')
    if (!live)
      tx(() => {
        db.prepare("INSERT OR REPLACE INTO mcp_asks VALUES(?,?,'waiting',?)").run(g.id, server, Date.now())
        // An amount from an earlier request does not travel with this one.
        db.prepare("UPDATE mcp_budget_asks SET state='answered' WHERE grant_id=? AND server=?").run(g.id, server)
        event(g.tenant, 'Remote MCP access asked for', server)
      })
    if (b.budget_microusd !== undefined && askForBudget(g.tenant, g.id, server, b.budget_microusd) === 'waiting') return asking()
    return reply.code(202).send(answer('waiting'))
  })
  // One request for money for each agent and service: the amount is null when a call was over budget and the agent named
  // none. A refusal stands for a day, as for access.
  function askForBudget(tenant: string, grantId: string, server: string, amount: number | null) {
    const asked = db.prepare('SELECT state,created,decided,amount_microusd AS amount FROM mcp_budget_asks WHERE grant_id=? AND server=?').get(grantId, server)
    const since = Date.now() - PENDING_FOR
    if (asked?.state === 'refused' && Number(asked.decided) > since) return 'refused'
    const live = asked?.state === 'waiting' && Number(asked.created) > since
    if (live && (amount === null || asked!.amount === amount)) return 'waiting'
    tx(() => {
      // Never the number of the request it replaces.
      const created = Math.max(Date.now(), Number(asked?.created ?? 0) + 1)
      db.prepare("INSERT OR REPLACE INTO mcp_budget_asks VALUES(?,?,?,'waiting',?,NULL)").run(grantId, server, amount, created)
      if (!live) event(tenant, 'Spend budget asked for', server)
    })
    return 'waiting'
  }
  // What waits for the owner: requests of agent access that still stands and still sits on a connected computer.
  const asks = (tenant: string) =>
    db
      .prepare(
        "SELECT a.grant_id,a.server AS server_id,s.label AS server,g.label AS agent,h.label AS host,a.created,(SELECT b.amount_microusd FROM mcp_budget_asks b WHERE b.grant_id=a.grant_id AND b.server=a.server AND b.state='waiting') AS budget_microusd FROM mcp_asks a JOIN mcp_servers s ON s.id=a.server JOIN grants g ON g.id=a.grant_id JOIN host_grants hg ON hg.grant_id=g.id JOIN cli_hosts h ON h.id=hg.host WHERE s.tenant=? AND g.tenant=s.tenant AND g.active=1 AND g.expires>? AND h.revoked=0 AND a.state='waiting' AND a.created>? ORDER BY a.created,a.grant_id",
      )
      .all(tenant, Date.now(), Date.now() - PENDING_FOR)
  // Requests for money from agents that already have their tools; one that waits for access carries its amount there.
  const budgetAsks = (tenant: string) =>
    db
      .prepare(
        "SELECT a.grant_id,a.server AS server_id,s.label AS server,g.label AS agent,h.label AS host,a.amount_microusd,a.created FROM mcp_budget_asks a JOIN mcp_servers s ON s.id=a.server JOIN grants g ON g.id=a.grant_id JOIN host_grants hg ON hg.grant_id=g.id JOIN cli_hosts h ON h.id=hg.host WHERE s.tenant=? AND g.tenant=s.tenant AND g.active=1 AND g.expires>? AND h.revoked=0 AND a.state='waiting' AND a.created>? AND EXISTS(SELECT 1 FROM mcp_grants m WHERE m.grant_id=a.grant_id AND m.server=a.server) ORDER BY a.created,a.grant_id",
      )
      .all(tenant, Date.now(), Date.now() - PENDING_FOR)
      .map((a) => {
        const budget = spend.latest(String(a.grant_id), String(a.server_id))
        return { ...a, budget: spend.live(budget) ? { cap_microusd: budget!.cap_microusd, used: spend.spent(budget!.id).used } : null }
      })
  // Calls that wait for the owner and could still run if approved: the access stands and sits on a connected computer,
  // and the permission and the tool are the ones the call was made under.
  const pending = (tenant: string) => {
    expire()
    return db
      .prepare(
        "SELECT c.id,c.server AS server_id,s.label AS server,s.tools,s.url,c.grant_id,c.tool,c.hash,c.arguments,c.created,g.label AS agent,m.digest FROM mcp_calls c JOIN mcp_servers s ON s.id=c.server JOIN grants g ON g.id=c.grant_id JOIN mcp_grants m ON m.grant_id=c.grant_id AND m.server=c.server AND m.tool=c.tool JOIN host_grants hg ON hg.grant_id=g.id JOIN cli_hosts h ON h.id=hg.host WHERE s.tenant=? AND c.tenant=s.tenant AND g.active=1 AND g.expires>? AND h.revoked=0 AND c.state='pending' ORDER BY c.created,c.id",
      )
      .all(tenant, Date.now())
      .flatMap(({ tools, url, grant_id, digest, ...c }) => {
        const args = open(String(c.arguments), String(c.id))
        const same =
          toolsOf({ tools }).some((t) => t.name === c.tool && t.digest === digest) &&
          hashed(canonical([c.server_id, c.tool, digest, args])) === c.hash
        // Under a budget, a call that waits is one with no known price: the card says the budget does not limit it.
        const unpriced =
          spend.live(spend.latest(String(grant_id), String(c.server_id))) &&
          quote(String(url), String(c.tool), args, spend.rate(String(c.server_id)), Date.now()) === null
        // A call that was waiting before reasons were asked for has none.
        const said = db.prepare('SELECT reason FROM mcp_call_reasons WHERE call=?').get(String(c.id))
        const reason = said ? String(open(String(said.reason), String(c.id) + '/reason')) : undefined
        return same ? [{ ...c, id: String(c.id), server_id: String(c.server_id), arguments: args, ...(reason ? { reason } : {}), ...(unpriced ? { unpriced } : {}) }] : []
      })
  }
  api.post('/admin/mcp/:id/asks/:grant/refuse', async (r) => {
    const s = owner(r),
      row = mine(s.tenant, target(r)),
      grantId = (r.params as { grant: string }).grant,
      // The time of the request the owner was shown: a later request is not the one being refused.
      { asked } = z.object({ asked: z.number().int() }).strict().parse(r.body)
    tx(() => {
      if (
        !db
          .prepare("UPDATE mcp_asks SET state='refused',created=? WHERE grant_id=? AND server=? AND state='waiting' AND created=? AND created>?")
          .run(Date.now(), grantId, String(row.id), asked, Date.now() - PENDING_FOR).changes
      )
        fail(409, 'That request is not waiting')
      db.prepare("UPDATE mcp_budget_asks SET state='answered' WHERE grant_id=? AND server=?").run(grantId, String(row.id))
      event(s.tenant, 'Remote MCP access refused', grantId)
    })
    return { ok: true }
  })
  api.post('/admin/mcp/:id/budget-asks/:grant/refuse', async (r) => {
    const s = owner(r),
      row = mine(s.tenant, target(r)),
      grantId = (r.params as { grant: string }).grant,
      { asked } = z.object({ asked: z.number().int() }).strict().parse(r.body)
    tx(() => {
      if (
        !db
          .prepare("UPDATE mcp_budget_asks SET state='refused',decided=? WHERE grant_id=? AND server=? AND state='waiting' AND created=? AND created>?")
          .run(Date.now(), grantId, String(row.id), asked, Date.now() - PENDING_FOR).changes
      )
        fail(409, 'That request is not waiting')
      event(s.tenant, 'Spend budget refused', grantId)
    })
    return { ok: true }
  })

  api.post('/v1/mcp/calls', async (r, reply) => {
    const g = agent(r),
      b = z
        .object({
          server_id: z.string().min(1).max(100),
          tool: z.string().min(1).max(128),
          arguments: z.record(z.string(), z.unknown()),
          idempotency_key: z.string().min(1).max(200),
          reason: z.string().max(2000).optional(),
        })
        .strict()
        .parse(r.body)
    expire()
    const { row, given } = granted(g, b.server_id, b.tool)
    const hash = hashed(canonical([b.server_id, b.tool, given.digest, b.arguments]))
    const find = () =>
      db
        .prepare('SELECT * FROM mcp_calls WHERE grant_id=? AND (idem=? OR id IN (SELECT call FROM mcp_call_keys WHERE grant_id=? AND idem=?))')
        .get(g.id, b.idempotency_key, g.id, b.idempotency_key) as
        | Record<string, any>
        | undefined
    let call = find()
    if (call && call.hash !== hash) fail(409, 'This key was used for another request')
    const now = () => terms(g.id, b.server_id, String(row.url), b.tool, b.arguments, granted(g, b.server_id, b.tool).given.ask)
    const asks = now().ask
    // The key lives in the memory of the computer's process, and a restart loses it. The same call asked again under a
    // new key takes over the one not yet sent, so the owner's approval of it is used. The claim below still sends it once.
    if (!call && asks) {
      const earlier = db
        .prepare(
          "SELECT id FROM mcp_calls WHERE grant_id=? AND hash=? AND state IN ('approved','pending') ORDER BY state,created DESC LIMIT 1",
        )
        .get(g.id, hash)
      if (earlier) {
        // Both keys stand for the call from here on, so a late retry under the first one asks for nothing new.
        db.prepare('INSERT INTO mcp_call_keys VALUES(?,?,?)').run(g.id, b.idempotency_key, String(earlier.id))
        call = find()
      }
    }
    if (!call) {
      const waiting = db
        .prepare("SELECT count(*) AS n FROM mcp_calls WHERE grant_id=? AND state='pending'")
        .get(g.id)!.n
      if (asks && Number(waiting) >= PENDING_MAX) fail(429, 'Too many calls wait for the owner')
      const id = 'mcpcall_' + randomUUID()
      // Checked before anything is recorded: a call without a reason never reaches the owner.
      const reason = asks ? approvalReason(b.reason) : undefined
      tx(() => {
        if (reason !== undefined) db.prepare('INSERT INTO mcp_call_reasons VALUES(?,?)').run(id, seal(reason, id + '/reason'))
        db.prepare('INSERT INTO mcp_calls VALUES(?,?,?,?,?,?,?,?,?,?,NULL,NULL)').run(
          id,
          g.tenant,
          g.id,
          b.server_id,
          b.tool,
          b.idempotency_key,
          hash,
          seal(b.arguments, id),
          asks ? 'pending' : 'new',
          Date.now(),
        )
        if (asks) event(g.tenant, 'Remote MCP call asked for', id)
      })
      call = find()!
    }
    const done = (state: string) => ({ call_id: String(call!.id), state })
    // 'new' is a call that needs no approval and has not been sent.
    const sendable = () => call!.state === 'approved' || (call!.state === 'new' && !asks)
    if (call.state === 'pending') return reply.code(202).send(done('pending'))
    // Asking is now required of a call recorded before it was.
    if (call.state === 'new' && asks) {
      const id = String(call.id),
        reason = approvalReason(b.reason)
      tx(() => {
        db.prepare('INSERT OR REPLACE INTO mcp_call_reasons VALUES(?,?)').run(id, seal(reason, id + '/reason'))
        db.prepare("UPDATE mcp_calls SET state='pending' WHERE id=? AND state='new'").run(id)
      })
      return reply.code(202).send(done('pending'))
    }
    if (!sendable()) return done(String(call.state))
    const capped = (cap: number) => {
      if (used(g.id, b.server_id, b.tool) >= cap)
        fail(429, 'The daily cap for this tool is used up')
    }
    // A budget replaces the count of calls a day.
    if (!now().budget) capped(Number(given.daily_cap))
    const session = await ready(row)
    // Both waits above took time: everything that allowed the call is read again, then it is claimed.
    const again = agent(r)
    const current = granted(again, b.server_id, b.tool).given
    if (current.digest !== given.digest) fail(409, 'The permission changed: ask again')
    const claim = () => tx(() => {
      // The cap and the age of the approval as they are now: either may have changed while connecting.
      expire()
      const at = terms(again.id, b.server_id, String(row.url), b.tool, b.arguments, current.ask)
      if (at.ask && call!.state !== 'approved') fail(409, 'The permission changed: ask again')
      if (!at.budget) capped(Number(current.daily_cap))
      if (
        !db
          .prepare("UPDATE mcp_calls SET state='sending',sent=? WHERE id=? AND state=?")
          .run(Date.now(), String(call!.id), String(call!.state)).changes
      )
        return false
      spend.reserve(
        { id: String(call!.id), tenant: g.tenant, grant: g.id, agent: String(again.label), server: b.server_id, service: String(row.label), tool: b.tool },
        at.budget,
        at.price,
      )
      return true
    })
    let claimed: boolean
    try {
      claimed = claim()
    } catch (error) {
      if (error instanceof Refusal && error.statusCode === 402) askForBudget(g.tenant, g.id, b.server_id, null)
      throw error
    }
    if (!claimed) return done(String(find()!.state))
    const outcome = await perform(session, b.tool, b.arguments)
    tx(() => {
      db.prepare('UPDATE mcp_calls SET state=? WHERE id=?').run(outcome.state, String(call!.id))
      if (outcome.answered) spend.settle(String(call!.id))
      event(g.tenant, 'Remote MCP call ' + outcome.state, String(call!.id))
    })
    return { ...done(outcome.state), ...(outcome.result ? { result: outcome.result } : {}) }
  })

  // Inside a transaction: raises or lowers a running budget, or starts one, and records the change.
  function setBudget(tenant: string, row: Record<string, any>, grantId: string, cap: number, expires?: number) {
    const agent = db
      .prepare('SELECT g.label FROM grants g WHERE g.id=? AND g.tenant=? AND g.active=1 AND EXISTS(SELECT 1 FROM mcp_grants m WHERE m.grant_id=g.id AND m.server=?)')
      .get(grantId, tenant, String(row.id))
    if (!agent) fail(409, 'Allow the agent its tools first')
    let budget = spend.latest(grantId, String(row.id))
    const before = spend.live(budget) ? budget!.cap_microusd : 0
    if (spend.live(budget))
      db.prepare('UPDATE mcp_budgets SET cap_microusd=?,expires=? WHERE id=?').run(cap, expires ?? budget!.expires, budget!.id)
    else {
      db.prepare('INSERT INTO mcp_budgets VALUES(?,?,?,?,?,?,?,NULL)').run('budget_' + randomUUID(), tenant, grantId, String(row.id), cap, expires ?? null, Date.now())
      budget = spend.latest(grantId, String(row.id))
    }
    spend.cap(tenant, budget!, String(agent!.label), String(row.label), cap - before)
    db.prepare("UPDATE mcp_budget_asks SET state='answered' WHERE grant_id=? AND server=?").run(grantId, String(row.id))
    event(tenant, 'Spend budget set', grantId)
  }

  api.post('/admin/mcp/:id/grants', async (r) => {
    const s = owner(r),
      row = mine(s.tenant, target(r)),
      b = z
        .object({
          grant_id: z.string().min(1).max(100),
          // When the answer is to a request: the time of the request the owner was shown.
          asked: z.number().int().optional(),
          // A budget set together with the tools it covers.
          budget: z.object({ cap_microusd: z.number().int().min(1).max(LARGE), expires: z.number().int().positive().optional() }).strict().optional(),
          tools: z
            .array(
              z
                .object({
                  name: z.string().min(1).max(128),
                  digest: z.string().length(64),
                  ask: z.boolean().optional(),
                  daily_cap: z.number().int().min(1).max(10000).default(20),
                })
                .strict(),
            )
            .max(TOOLS_MAX),
        })
        .strict()
        .parse(r.body)
    if (
      !db
        .prepare(
          'SELECT 1 FROM grants g JOIN host_grants hg ON hg.grant_id=g.id JOIN cli_hosts h ON h.id=hg.host WHERE g.id=? AND g.tenant=? AND g.active=1 AND h.revoked=0',
        )
        .get(b.grant_id, s.tenant)
    )
      fail(409, 'Choose agent access that is bound to a connected computer')
    const offered = new Map(toolsOf(row).map((t) => [t.name, t]))
    tx(() => {
      // An answer gives nothing once its request is refused, over, already answered or replaced by a later one.
      if (
        b.asked !== undefined &&
        !asks(s.tenant).some((a) => a.grant_id === b.grant_id && a.server_id === row.id && a.created === b.asked)
      )
        fail(409, 'That request is not waiting')
      db.prepare('DELETE FROM mcp_grants WHERE grant_id=? AND server=?').run(b.grant_id, String(row.id))
      // The owner chose a level anew: no budget, past or present, applies to it. The ledger keeps what was spent.
      db.prepare('DELETE FROM mcp_budgets WHERE grant_id=? AND server=?').run(b.grant_id, String(row.id))
      for (const t of b.tools) {
        // The owner allows what was on their screen, not what the server offers by now.
        const tool = offered.get(t.name)
        if (tool?.digest !== t.digest) fail(409, 'The tool list changed: look at it again')
        db.prepare('INSERT INTO mcp_grants VALUES(?,?,?,?,?,?)').run(
          b.grant_id,
          String(row.id),
          t.name,
          t.digest,
          Number(t.ask ?? !tool!.read_only),
          t.daily_cap,
        )
      }
      db.prepare('DELETE FROM mcp_asks WHERE grant_id=? AND server=?').run(b.grant_id, String(row.id))
      db.prepare("UPDATE mcp_budget_asks SET state='answered' WHERE grant_id=? AND server=?").run(b.grant_id, String(row.id))
      event(s.tenant, 'Remote MCP tools allowed', b.grant_id)
      if (b.budget && b.tools.length) setBudget(s.tenant, row, b.grant_id, b.budget.cap_microusd, b.budget.expires)
    })
    return { ok: true }
  })
  for (const [verb, state, action] of [
    ['approve', 'approved', 'Remote MCP call approved'],
    ['deny', 'denied', 'Remote MCP call denied'],
  ] as const)
    api.post('/admin/mcp/calls/:id/' + verb, async (r) => {
      const s = owner(r),
        b = z.object({ shown_sha256: z.string().length(64) }).strict().parse(r.body)
      tx(() => {
        if (!pending(s.tenant).some((c) => c.id === target(r))) fail(409, 'This call can no longer run')
        // The hash covers server, tool, its digest and the exact arguments the owner was shown.
        if (
          !db
            .prepare("UPDATE mcp_calls SET state=?,decided=? WHERE id=? AND tenant=? AND hash=? AND state='pending'")
            .run(state, Date.now(), target(r), s.tenant, b.shown_sha256).changes
        )
          fail(409, 'Approval unavailable')
        event(s.tenant, action, target(r))
      })
      return { ok: true }
    })

  // The console shows a budget with what is used of it.
  const budgetsOf = (server: string) =>
    (db
      .prepare('SELECT b.* FROM mcp_budgets b JOIN grants g ON g.id=b.grant_id WHERE b.server=? AND g.active=1 AND b.rowid IN (SELECT max(rowid) FROM mcp_budgets GROUP BY grant_id,server) ORDER BY b.grant_id')
      .all(server) as unknown as Budget[]).map((b) => ({
      grant_id: b.grant_id,
      cap_microusd: b.cap_microusd,
      expires: b.expires,
      revoked: b.revoked,
      ...spend.spent(b.id),
    }))
  // Calls the owner may still have to say something about: money held for an answer that never came, and calls that ran
  // with no known price and have no cost recorded.
  const unsettled = (server: string) =>
    db
      .prepare(
        "SELECT r.call_id,r.agent,r.tool,r.amount_microusd,r.at,CASE WHEN e.seq IS NULL THEN 'held' ELSE 'unknown' END AS kind FROM mcp_spend r JOIN mcp_calls c ON c.id=r.call_id LEFT JOIN mcp_spend e ON e.call_id=r.call_id AND e.kind IN ('settle','release') WHERE r.kind='reserve' AND c.server=? AND c.state<>'sending' AND (e.seq IS NULL OR (e.kind='settle' AND NOT EXISTS(SELECT 1 FROM mcp_spend k WHERE k.call_id=r.call_id AND k.kind IN ('settle','correct') AND k.amount_microusd IS NOT NULL))) ORDER BY r.seq DESC LIMIT 50",
      )
      .all(server)
  // What this service's tools cost, or null for a service with no price table.
  function pricing(server: string, url: string) {
    const host = new URL(url).host
    if (!Object.hasOwn(tables, host)) return null
    const table = tables[host]
    return {
      source: table.source,
      as_of: table.as_of,
      stale: !(Date.now() - Date.parse(table.as_of) <= STALE_AFTER),
      microusd_per_credit: spend.rate(server) ?? table.microusd_per_credit,
      tools: Object.entries(table.tools).map(([name, rule]) => ({ name, credits: rule.credits })),
    }
  }
  const amount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
  const note = z.string().trim().min(1).max(500)

  // Sets or changes an agent's budget on a service. The tools it covers are the ones already allowed.
  api.post('/admin/mcp/:id/budgets', async (r) => {
    const s = owner(r),
      row = mine(s.tenant, target(r)),
      b = z
        .object({ grant_id: z.string().min(1).max(100), cap_microusd: amount.max(LARGE), expires: z.number().int().positive().optional(), asked: z.number().int().optional(), was: amount.optional() })
        .strict()
        .parse(r.body)
    tx(() => {
      // When the answer is to a request: the time of the request the owner was shown.
      if (b.asked !== undefined && !budgetAsks(s.tenant).some((a: any) => a.grant_id === b.grant_id && a.server_id === row.id && a.created === b.asked))
        fail(409, 'That request is not waiting')
      // The running cap the owner was shown, 0 for none: a top-up is a sum on top of it.
      const running = spend.latest(b.grant_id, String(row.id))
      if (b.was !== undefined && b.was !== (spend.live(running) ? running!.cap_microusd : 0)) fail(409, 'The budget changed: look at it again')
      setBudget(s.tenant, row, b.grant_id, b.cap_microusd, b.expires)
    })
    return { ok: true }
  })
  // Ends a budget. Paid calls then ask each time.
  api.delete('/admin/mcp/:id/budgets/:grant', async (r) => {
    const s = owner(r),
      row = mine(s.tenant, target(r)),
      grantId = (r.params as { grant: string }).grant
    tx(() => {
      const budget = spend.latest(grantId, String(row.id))
      if (!spend.live(budget)) fail(409, 'No budget is running')
      db.prepare('UPDATE mcp_budgets SET revoked=? WHERE id=?').run(Date.now(), budget!.id)
      db.prepare("UPDATE mcp_budget_asks SET state='revoked' WHERE grant_id=? AND server=? AND state='waiting'").run(grantId, String(row.id))
      event(s.tenant, 'Spend budget ended', grantId)
    })
    return { ok: true }
  })
  // What one credit of this service costs the owner.
  api.post('/admin/mcp/:id/rate', async (r) => {
    const s = owner(r),
      row = mine(s.tenant, target(r)),
      b = z.object({ microusd_per_credit: z.number().int().min(1).max(1000000000) }).strict().parse(r.body)
    tx(() => {
      db.prepare('INSERT OR REPLACE INTO mcp_rates VALUES(?,?)').run(String(row.id), b.microusd_per_credit)
      event(s.tenant, 'Credit rate set', String(row.id))
    })
    return { ok: true }
  })
  const spentCall = (tenant: string, call: string) =>
    (db.prepare('SELECT state FROM mcp_calls WHERE id=? AND tenant=?').get(call, tenant) as { state: string } | undefined) ??
    fail(404, 'Call unavailable')
  // A held reservation: the service's answer never came, so the owner says what happened.
  api.post('/admin/mcp/calls/:id/spend', async (r) => {
    const s = owner(r),
      b = z.object({ amount_microusd: amount.optional(), release: z.literal(true).optional(), confirm_amount_microusd: amount.optional(), note }).strict().parse(r.body)
    if ((b.amount_microusd === undefined) === (b.release === undefined)) fail(400, 'Give an amount or release the reservation')
    if (b.amount_microusd !== undefined && b.amount_microusd > LARGE && b.confirm_amount_microusd !== b.amount_microusd)
      fail(409, 'Repeat an amount this large to confirm it')
    tx(() => {
      const state = spentCall(s.tenant, target(r)).state
      if (state === 'sending' || !spend.reservation(target(r)) || spend.ended(target(r))) fail(409, 'Nothing is held for this call')
      spend.resolve(target(r), b.release ? 'release' : b.amount_microusd!, b.note)
      event(s.tenant, b.release ? 'Held spend released' : 'Held spend settled', target(r))
    })
    return { ok: true }
  })
  // What a settled call really cost, however far from the estimate.
  api.post('/admin/mcp/calls/:id/correct', async (r) => {
    const s = owner(r),
      b = z.object({ entry_id: z.uuid(), amount_microusd: amount, confirm_amount_microusd: amount.optional(), note }).strict().parse(r.body)
    if (b.amount_microusd > LARGE && b.confirm_amount_microusd !== b.amount_microusd) fail(409, 'Repeat an amount this large to confirm it')
    tx(() => {
      spentCall(s.tenant, target(r))
      if (spend.ended(target(r))?.kind !== 'settle') fail(409, 'Only a settled call can be corrected')
      if (spend.correct(target(r), b.entry_id, b.amount_microusd, b.note)) event(s.tenant, 'Spend corrected', target(r))
    })
    return { ok: true }
  })

  api.get('/oauth/mcp/client.json', async () => ({ client_id: clientDocument, ...metadata() }))

  api.get('/admin/mcp', async (r) => {
    const s = owner(r),
      waiting = pending(s.tenant)
    return db
      .prepare('SELECT id,label,url,tools,listed FROM mcp_servers WHERE tenant=? ORDER BY label,id')
      .all(s.tenant)
      .map((row) => ({
        ...row,
        tools: toolsOf(row),
        grants: db
          .prepare(
            'SELECT m.grant_id,m.tool,m.digest,m.ask,m.daily_cap,g.label FROM mcp_grants m JOIN grants g ON g.id=m.grant_id WHERE m.server=? AND g.active=1 ORDER BY g.label,m.tool',
          )
          .all(String(row.id)),
        asks: asks(s.tenant).filter((a) => a.server_id === row.id),
        budgets: budgetsOf(String(row.id)),
        budget_asks: budgetAsks(s.tenant).filter((a: any) => a.server_id === row.id),
        unsettled: unsettled(String(row.id)),
        pricing: pricing(String(row.id), String(row.url)),
        pending: waiting.filter((c) => c.server_id === row.id),
      }))
  })

  api.post('/admin/mcp', async (r) => {
    const s = owner(r),
      b = z
        .object({ label: z.string().trim().min(1).max(200), url: z.string().min(1).max(2000) })
        .strict()
        .parse(r.body),
      endpoint = secureUrl(b.url, 'The server')
    const found = await discover(endpoint),
      registered = await client(found.server),
      state = random(),
      verifier = random(),
      id = hashed(state)
    db.prepare('DELETE FROM mcp_states WHERE expires<=?').run(Date.now())
    db.prepare('INSERT INTO mcp_states VALUES(?,?,?,?,?)').run(
      id,
      s.token,
      s.tenant,
      Date.now() + 600000,
      seal(
        {
          label: b.label,
          url: endpoint.href,
          ...registered,
          token_endpoint: found.server.token_endpoint,
          resource: found.resource,
          issuer: found.server.issuer,
          iss_required: !!found.server.authorization_response_iss_parameter_supported,
          verifier,
        },
        id,
      ),
    )
    const url = secureUrl(found.server.authorization_endpoint, 'The authorization endpoint')
    const query = {
      response_type: 'code',
      client_id: registered.client_id,
      redirect_uri: callback,
      state,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      resource: found.resource,
      ...(found.scope ? { scope: found.scope } : {}),
    }
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
    return { url: url.href }
  })

  const answered = z.object({
    code: z.string().min(1).max(4000),
    state: z.string().min(1).max(200),
    iss: z.string().max(2000).optional(),
  })
  type Answer = z.infer<typeof answered>
  const purge = () => db.prepare('DELETE FROM mcp_handoffs WHERE expires<=?').run(Date.now())

  // Redeems a sign-in answer for the session that started it, once, and stores the connection.
  async function redeem(r: FastifyRequest, s: ReturnType<typeof owner>, q: Answer) {
    const key = hashed(q.state)
    const row = db
      .prepare('SELECT * FROM mcp_states WHERE id=? AND session=? AND tenant=? AND expires>?')
      .get(key, s.token, s.tenant, Date.now())
    if (!row || !db.prepare('DELETE FROM mcp_states WHERE id=?').run(key).changes)
      fail(400, 'Authorization expired')
    db.prepare('DELETE FROM mcp_handoffs WHERE state=?').run(key)
    const b = open(String(row!.envelope), key)
    if (q.iss === undefined ? b.iss_required : q.iss !== b.issuer)
      fail(400, 'The answer came from another authorization server')
    const tokens = await token(b, {
      grant_type: 'authorization_code',
      code: q.code,
      code_verifier: b.verifier,
      redirect_uri: callback,
    })
    const held: Secret = {
      client_id: b.client_id,
      client_secret: b.client_secret,
      token_endpoint: b.token_endpoint,
      resource: b.resource,
      ...tokens,
    }
    const id = 'mcp_' + randomUUID()
    tx(() => {
      // Asked again: the sign-in may have ended while the token was fetched.
      if (owner(r).tenant !== s.tenant) fail(403, 'Workspace changed')
      db.prepare('INSERT INTO mcp_servers VALUES(?,?,?,?,?,?,NULL,?)').run(
        id,
        s.tenant,
        b.label,
        b.url,
        seal(held, id),
        '[]',
        Date.now(),
      )
      event(s.tenant, 'Remote MCP server connected', id)
    })
    // The connection stands if the list cannot be read now: it can be read again from the console.
    await snapshot(id).catch(() => r.log.warn('Remote MCP tool list not read'))
    return id
  }

  // A browser is at the other end of the callback, so what it gets is a page.
  const page = (reply: FastifyReply, status: number, sent: { html: string; policy: string }) =>
    reply
      .code(status)
      .type('text/html; charset=utf-8')
      .header('Content-Security-Policy', sent.policy)
      .header('Referrer-Policy', 'no-referrer')
      .send(sent.html)

  // The sign-in may end in a browser that is not unlocked, or unlocked as someone else: another profile, another
  // computer. That browser cannot finish it. It is given a short code to carry to where it was started, which is
  // worth nothing without that session.
  function handoff(q: Answer, state: string, expires: number) {
    purge()
    db.prepare('DELETE FROM mcp_handoffs WHERE state=?').run(state)
    const until = Math.min(Date.now() + HANDOFF_FOR, expires)
    for (;;) {
      const code = randomBytes(3).toString('hex'),
        id = hashed(code)
      const taken = db
        .prepare('INSERT OR IGNORE INTO mcp_handoffs VALUES(?,?,?,?)')
        .run(id, state, until, seal(q, 'mcp-handoff/' + id + '/' + state))
      if (taken.changes) return code
    }
  }

  api.get('/oauth/mcp/callback', async (r, reply) => {
    const q = answered.safeParse(r.query)
    const started =
      q.success &&
      db.prepare('SELECT session,tenant,expires FROM mcp_states WHERE id=? AND expires>?').get(hashed(q.data.state), Date.now())
    if (!q.success || !started) return page(reply, 400, stoppedPage())
    let s: ReturnType<typeof owner> | undefined
    try {
      s = owner(r)
    } catch (error) {
      if (!(error instanceof Refusal)) throw error
    }
    if (!s || s.token !== started.session || s.tenant !== started.tenant)
      return page(reply, 200, handoffPage(handoff(q.data, hashed(q.data.state), Number(started.expires))))
    let id: string
    try {
      id = await redeem(r, s, q.data)
    } catch (error) {
      const status = error instanceof Refusal ? error.statusCode : 500
      r.log.warn('Remote MCP sign-in not finished (' + status + ')')
      return page(reply, status, stoppedPage())
    }
    return reply.redirect(origin + '/vault/' + encodeURIComponent(id))
  })

  // What the person brings back from the other browser: the short code, or the whole address it ended on.
  api.post('/admin/mcp/complete', async (r) => {
    const s = owner(r),
      given = z.object({ answer: z.string().trim().min(1).max(8000) }).strict().parse(r.body).answer
    purge()
    let q: Answer
    if (/^[0-9a-f]{6}$/i.test(given)) {
      const id = hashed(given.toLowerCase())
      // Only the session that started the sign-in may spend its code.
      const row = db
        .prepare(
          'SELECT h.state,h.envelope FROM mcp_handoffs h JOIN mcp_states m ON m.id=h.state WHERE h.id=? AND m.session=? AND m.tenant=? AND m.expires>?',
        )
        .get(id, s.token, s.tenant, Date.now())
      if (!row || !db.prepare('DELETE FROM mcp_handoffs WHERE id=?').run(id).changes)
        fail(400, 'That code has expired, was used, or belongs to a sign-in started elsewhere')
      q = answered.parse(open(String(row!.envelope), 'mcp-handoff/' + id + '/' + String(row!.state)))
    } else {
      const url = URL.canParse(given) ? new URL(given) : undefined
      const parsed = answered.safeParse(Object.fromEntries(url?.searchParams ?? []))
      if (!url || url.origin + url.pathname !== callback || !parsed.success)
        fail(400, 'Paste the 6-character code, or the whole address the sign-in ended on')
      q = parsed.data!
    }
    const id = await redeem(r, s, q)
    return { id, redirect: '/vault/' + encodeURIComponent(id) }
  })

  const target = (r: FastifyRequest) => (r.params as { id: string }).id
  api.post('/admin/mcp/:id/tools', async (r) => {
    const s = owner(r),
      row = mine(s.tenant, target(r))
    return { tools: await snapshot(String(row.id)) }
  })
  api.delete('/admin/mcp/:id', async (r) => {
    const s = owner(r),
      row = mine(s.tenant, target(r))
    tx(() => {
      // A call the ledger names stays, without its arguments: what is held or recorded for it can still be resolved.
      db.prepare("UPDATE mcp_calls SET arguments='' WHERE server=?").run(String(row.id))
      db.prepare('DELETE FROM mcp_call_reasons WHERE call IN (SELECT id FROM mcp_calls WHERE server=?)').run(String(row.id))
      db.prepare('DELETE FROM mcp_call_keys WHERE call IN (SELECT id FROM mcp_calls WHERE server=?)').run(String(row.id))
      db.prepare('DELETE FROM mcp_calls WHERE server=? AND id NOT IN (SELECT call_id FROM mcp_spend WHERE call_id IS NOT NULL)').run(String(row.id))
      for (const table of ['mcp_grants', 'mcp_asks', 'mcp_budget_asks', 'mcp_budgets', 'mcp_rates'])
        db.prepare('DELETE FROM ' + table + ' WHERE server=?').run(String(row.id))
      db.prepare('DELETE FROM mcp_servers WHERE id=?').run(String(row.id))
      event(s.tenant, 'Remote MCP server removed', String(row.id))
    })
    return { ok: true }
  })
  return { asks, budgetAsks, pending }
}

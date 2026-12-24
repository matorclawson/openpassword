// Remote MCP servers the owner connects: discovery, OAuth sign-in, token custody and a snapshot of the tools each one
// offers. Nothing here lets an agent call a tool. The tables are its own, so an earlier release opens the vault as before.
import type { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { canonical } from './request-digest.ts'
import { Refusal } from './refusal.ts'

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
export type Tool = { name: string; description: string; digest: string; read_only: boolean }

const PROTOCOL = '2025-06-18'
const ANSWER_MAX = 1048576
const TOOLS_MAX = 200
const PAGES_MAX = 20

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

async function text(res: Response) {
  const reader = res.body?.getReader(),
    chunks: Buffer[] = []
  let size = 0
  if (reader)
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.length
      if (size > ANSWER_MAX) {
        await reader.cancel()
        fail(422, 'The server answered with more than 1 MiB')
      }
      chunks.push(Buffer.from(part.value))
    }
  return Buffer.concat(chunks).toString('utf8')
}
async function json(res: Response, what: string): Promise<any> {
  try {
    return JSON.parse(await text(res))
  } catch (error) {
    if (error instanceof Refusal) throw error
    return fail(422, what + ' was not readable')
  }
}

// One JSON-RPC answer, from a JSON body or from the event stream a Streamable HTTP server may use instead.
async function answer(res: Response, id: number) {
  if (!res.headers.get('content-type')?.startsWith('text/event-stream'))
    return json(res, 'The MCP answer')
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
      if (size > ANSWER_MAX) {
        await reader.cancel()
        fail(422, 'The server answered with more than 1 MiB')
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
  const { origin, outbound, session, seal, open, event, tx } = deps
  db.exec(`CREATE TABLE IF NOT EXISTS mcp_servers(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,label TEXT NOT NULL,url TEXT NOT NULL,secret TEXT NOT NULL,tools TEXT NOT NULL,listed INTEGER,created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mcp_states(id TEXT PRIMARY KEY,session TEXT NOT NULL,tenant TEXT NOT NULL,expires INTEGER NOT NULL,envelope TEXT NOT NULL)`)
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

  const send = async (url: URL, init: RequestInit) => {
    const res = await outbound(url, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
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

  async function listTools(endpoint: URL, access: string): Promise<Tool[] | 'unauthorized'> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer ' + access,
    }
    const post = (body: object) =>
      send(endpoint, { method: 'POST', headers: { ...headers }, body: JSON.stringify(body) })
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

  api.get('/oauth/mcp/client.json', async () => ({ client_id: clientDocument, ...metadata() }))

  api.get('/admin/mcp', async (r) => {
    const s = owner(r)
    return db
      .prepare('SELECT id,label,url,tools,listed FROM mcp_servers WHERE tenant=? ORDER BY label,id')
      .all(s.tenant)
      .map((row) => ({ ...row, tools: JSON.parse(String(row.tools)) as Tool[] }))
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

  api.get('/oauth/mcp/callback', async (r, reply) => {
    const s = owner(r)
    const q = z
      .object({
        code: z.string().min(1).max(4000),
        state: z.string().min(1).max(200),
        iss: z.string().max(2000).optional(),
      })
      .parse(r.query)
    const key = hashed(q.state)
    const row = db
      .prepare('SELECT * FROM mcp_states WHERE id=? AND session=? AND tenant=? AND expires>?')
      .get(key, s.token, s.tenant, Date.now())
    if (!row || !db.prepare('DELETE FROM mcp_states WHERE id=?').run(key).changes)
      fail(400, 'Authorization expired')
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
    return reply.redirect(origin + '/connections?mcp=' + encodeURIComponent(id))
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
      db.prepare('DELETE FROM mcp_servers WHERE id=?').run(String(row.id))
      event(s.tenant, 'Remote MCP server removed', String(row.id))
    })
    return { ok: true }
  })
}

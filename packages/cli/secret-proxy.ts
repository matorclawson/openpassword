// A loopback door to one stored secret: an unmodified vendor SDK points its base address here and gives this proxy's key
// as its API key. Each request the connection's call policy allows is sent on as one stored_secret.call under this
// profile's grant, signed by the host, and the vendor's answer comes back as the vendor sent it. The vendor key stays in
// the broker; this process never holds it. One process serves one grant on one connection, to callers that present the
// key it wrote for them.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export type SecretPolicy = {
  origin: string
  header: string
  prefix: string
  methods: string[]
  paths: string[]
  headers: string[]
  max_request_bytes: number
  max_response_bytes: number
  opaque_writes: boolean
}
type Result = {
  status: number
  headers?: Record<string, string>
  body_base64?: string
  body_bytes?: number
  body_sha256?: string
}
export type Invocation = { status: string; execution_id?: string; result?: Result }
export type Invoke = (args: Record<string, unknown>, idempotencyKey: string) => Promise<Invocation>
export type LogLine = {
  at: string
  method: string
  path: string
  outcome: string
  status: number
  execution_id: string | null
  request_bytes: number
  request_sha256: string | null
  response_bytes: number
  response_sha256: string | null
}
export type SecretProxyOptions = {
  port: number
  key: string
  policy: SecretPolicy
  invoke: Invoke
  // How long a write may wait for the owner's approval before the app is answered 504.
  waitMs: number
  pollMs?: number
  log: (line: LogLine) => void
}

// The caller headers a stored-secret call takes besides the x- headers the policy names (#90's callerHeader).
const contentHeaders = ['content-type', 'accept', 'accept-language']
const sha256 = (v: Buffer) => createHash('sha256').update(v).digest('hex')
const digest = (v: string) => createHash('sha256').update(v).digest()
// UTF-8 text without control characters other than tab and line breaks goes as text; anything else as base64.
const unreadable = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/
function asText(bytes: Buffer): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return unreadable.test(text) ? null : text
  } catch {
    return null
  }
}
// A prefix matches at a segment boundary, as the broker matches it. The broker checks again; this only spares it calls
// that cannot pass.
const within = (path: string, prefix: string) =>
  path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : prefix + '/')

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}
function refuse(response: ServerResponse, status: number, message: string) {
  response
    .writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    .end(JSON.stringify({ error: { message, type: 'openpassword_proxy' } }))
}
// The whole body up to the limit, or undefined when it is larger. What is over the limit is read and dropped.
function receive(request: IncomingMessage, limit: number) {
  return new Promise<Buffer | undefined>((resolve, reject) => {
    const parts: Buffer[] = []
    let size = 0
    request.on('data', (part: Buffer) => {
      size += part.length
      if (size <= limit) parts.push(part)
    })
    request.on('end', () => resolve(size > limit ? undefined : Buffer.concat(parts)))
    request.on('error', reject)
  })
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
// A broker refusal becomes the proxy's own status, never one an app could take for the vendor's.
function brokerStatus(error: unknown) {
  const status = (error as { status?: number }).status
  if (status === 413) return new Refused(413, 'The request is over the call policy’s limit')
  if (status === 401 || status === 403 || status === 409 || status === 422)
    return new Refused(403, 'OpenPassword refused this call')
  return new Refused(502, 'The broker or the host bridge could not be reached')
}

export function serveSecretProxy(options: SecretProxyOptions) {
  const { policy, key, invoke, waitMs, log } = options
  const pollMs = options.pollMs ?? 2000
  // The app sends this proxy's key where the vendor's key would go, in the vendor's own form.
  const keyHeader = policy.header.toLowerCase()
  const expected = digest(policy.prefix + key)
  const passed = new Set([...contentHeaders, ...policy.headers.map((h) => h.toLowerCase())])
  let own: string[] = []

  async function call(args: Record<string, unknown>) {
    // A fresh key per request: two identical requests are two calls. A wait reuses it only for this request.
    const idempotencyKey = randomUUID()
    const deadline = Date.now() + waitMs
    for (;;) {
      let answer: Invocation
      try {
        answer = await invoke(args, idempotencyKey)
      } catch (error) {
        throw brokerStatus(error)
      }
      if (answer.status === 'confirmed' && answer.result) return answer
      if (answer.status === 'approval_required') {
        // Past the wait the key is dropped, so a later approval of this execution sends nothing.
        if (Date.now() + pollMs > deadline)
          throw Object.assign(new Refused(504, 'The call is waiting for the owner’s approval'), {
            execution_id: answer.execution_id,
          })
        await pause(pollMs)
        continue
      }
      if (answer.status === 'refused')
        throw Object.assign(new Refused(403, 'The owner refused this call'), {
          execution_id: answer.execution_id,
        })
      throw Object.assign(new Refused(502, 'The call’s outcome is unknown'), {
        execution_id: answer.execution_id,
      })
    }
  }

  async function forward(request: IncomingMessage, response: ServerResponse, line: LogLine) {
    // Only this address by its loopback names: a name made to resolve here is turned away.
    if (!own.includes(String(request.headers.host)))
      throw new Refused(403, 'Address this proxy by its loopback address')
    // A browser names the page it acts for. Nothing here is for a web page.
    if (request.headers.origin !== undefined)
      throw new Refused(403, 'This proxy does not serve web pages')
    const given = request.headers[keyHeader]
    if (typeof given !== 'string' || !timingSafeEqual(digest(given), expected))
      throw new Refused(401, 'Give this proxy’s key as the API key')
    const url = new URL(String(request.url), 'http://loopback')
    line.path = url.pathname
    if (!policy.methods.includes(line.method))
      throw new Refused(405, 'Method outside the call policy')
    if (!policy.paths.some((p) => within(url.pathname, p)))
      throw new Refused(404, 'Path outside the call policy')
    const query: Record<string, string> = {}
    for (const [k, v] of url.searchParams) {
      if (Object.hasOwn(query, k)) throw new Refused(400, 'A query field is given twice')
      query[k] = v
    }
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(request.headers))
      if (k !== keyHeader && passed.has(k) && typeof v === 'string') headers[k] = v
    let body: Buffer | undefined
    if (line.method !== 'GET') {
      body = await receive(request, policy.max_request_bytes)
      if (!body) throw new Refused(413, 'The request is over the call policy’s limit')
      if (body.length === 0) body = undefined
    }
    line.request_bytes = body?.length ?? 0
    line.request_sha256 = body ? sha256(body) : null
    const text = body ? asText(body) : null
    const args = {
      method: line.method,
      path: url.pathname,
      ...(Object.keys(query).length ? { query } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(body ? (text !== null ? { body: text } : { body_base64: body.toString('base64') }) : {}),
    }
    const answer = await call(args)
    line.execution_id = answer.execution_id ?? null
    const result = answer.result!
    const bytes = Buffer.from(result.body_base64 ?? '', 'base64')
    // What came back must be what the broker received from the vendor.
    if (result.body_sha256 !== undefined && sha256(bytes) !== result.body_sha256)
      throw new Refused(502, 'The answer did not arrive whole')
    const out: Record<string, string> = { 'Cache-Control': 'no-store' }
    for (const [k, v] of Object.entries(result.headers ?? {}))
      if (k.toLowerCase() !== 'content-length') out[k] = v
    response.writeHead(result.status, out).end(bytes)
    line.outcome = 'sent'
    line.status = result.status
    line.response_bytes = bytes.length
    line.response_sha256 = sha256(bytes)
  }

  const server: Server = createServer((request, response) => {
    const line: LogLine = {
      at: new Date().toISOString(),
      method: String(request.method),
      path: '',
      outcome: 'refused',
      status: 0,
      execution_id: null,
      request_bytes: 0,
      request_sha256: null,
      response_bytes: 0,
      response_sha256: null,
    }
    forward(request, response, line)
      .catch((error) => {
        const refused =
          error instanceof Refused
            ? error
            : new Refused(502, 'The proxy could not complete the call')
        line.status = refused.status
        line.execution_id = (error as { execution_id?: string }).execution_id ?? line.execution_id
        if (response.headersSent) response.destroy()
        else refuse(response, refused.status, refused.message)
      })
      .finally(() => log(line))
  })
  const ready = new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, '127.0.0.1', () => {
      const bound = (server.address() as AddressInfo).port
      own = ['127.0.0.1:' + bound, 'localhost:' + bound]
      resolve(bound)
    })
  })
  return { server, ready }
}

// The grant must be for exactly one operation, stored_secret.call, on the connection named, with a call policy set.
export function secretGrant(
  caps: {
    connection_id: string
    label?: string
    operations: { id: string; call_policy?: SecretPolicy | null }[]
  },
  connection: string,
) {
  if (connection !== caps.connection_id && connection !== caps.label)
    throw Error('This profile’s grant is for another connection')
  if (caps.operations.length !== 1 || caps.operations[0].id !== 'stored_secret.call')
    throw Error('This grant must allow stored_secret.call and nothing else')
  const policy = caps.operations[0].call_policy
  if (!policy) throw Error('The connection has no call policy')
  return policy
}

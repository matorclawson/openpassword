import { z } from 'zod'
import { createHash } from 'node:crypto'
// A stored key is used only through the broker: the owner names one HTTPS origin, the header the key goes in, the
// methods and the path prefixes, and an agent's call is checked against them. The agent never receives the key.
export const secretCallOperation = 'stored_secret.call'
export const secretCallMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
const MiB = 1048576
// Headers the key may not be put in: the transport sets them, or a caller may set them itself.
const reservedHeaders = new Set([
  'host',
  'content-length',
  'content-type',
  'content-encoding',
  'accept',
  'accept-language',
  'accept-encoding',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'expect',
  'cookie',
  'user-agent',
  'proxy-authorization',
])
const prefixPath = z
  .string()
  .min(1)
  .max(200)
  .refine((p) => p.startsWith('/') && safePath(p), 'Give each path as a plain prefix starting with /')
export const callPolicy = z
  .object({
    origin: z
      .string()
      .max(300)
      .refine((value) => {
        let url: URL
        try {
          url = new URL(value)
        } catch {
          return false
        }
        return (
          url.protocol === 'https:' &&
          !url.username &&
          !url.password &&
          url.origin === value &&
          !!url.hostname
        )
      }, 'Give the origin as https://host with no path, user or password'),
    header: z
      .string()
      .regex(/^[A-Za-z0-9-]{1,64}$/, 'Give a plain header name')
      .refine((h) => !reservedHeaders.has(h.toLowerCase()), 'That header cannot carry the key'),
    prefix: z
      .string()
      .max(40)
      .regex(/^[\x20-\x7e]*$/, 'The prefix is plain printable text')
      .default(''),
    methods: z.array(z.enum(secretCallMethods)).min(1).max(5),
    paths: z.array(prefixPath).min(1).max(20),
    max_request_bytes: z.number().int().min(0).max(10 * MiB).default(MiB),
    max_response_bytes: z.number().int().min(1).max(50 * MiB).default(10 * MiB),
    // With this set the owner may approve a write whose body cannot be shown (binary, not UTF-8 text, or over 16 KiB),
    // seeing only its size and digest.
    opaque_writes: z.boolean().default(false),
  })
  .strict()
  .transform((p) => ({ ...p, methods: [...new Set(p.methods)], paths: [...new Set(p.paths)] }))
export type CallPolicy = z.output<typeof callPolicy>
// No dot segments, no doubled or backslashes, no encoded slash, dot, backslash or percent, nothing outside a path.
function safePath(path: string) {
  if (!/^\/[A-Za-z0-9\-._~!$&'()*+,;=:@/%]*$/.test(path)) return false
  if (path.includes('//') || path.includes('\\')) return false
  if (/%(?![0-9A-Fa-f]{2})/.test(path) || /%(2e|2f|5c|25|00)/i.test(path)) return false
  return !path.split('/').some((segment) => segment === '.' || segment === '..')
}
// A prefix matches at a segment boundary, so /v1/text never admits /v1/text-admin.
const within = (path: string, prefix: string) =>
  path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : prefix + '/')
const headerValue = z.string().max(1000).regex(/^[\x20-\x7e]*$/)
const callArguments = z
  .object({
    method: z.enum(secretCallMethods),
    path: z.string().min(1).max(2048),
    query: z.record(z.string().min(1).max(100), z.string().max(2000)).optional(),
    headers: z.record(z.string().min(1).max(64), headerValue).optional(),
    body: z.string().optional(),
    body_base64: z
      .string()
      .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/)
      .optional(),
  })
  .strict()
export type SecretCall = z.output<typeof callArguments>
// A header the caller may send: a few content headers and its own x- headers. Never the key's header, and never one
// that asks the service to treat the call as another method, which would turn an unapproved read into a write.
function callerHeader(name: string, keyHeader: string) {
  const n = name.toLowerCase()
  if (n === keyHeader.toLowerCase()) return false
  if (['content-type', 'accept', 'accept-language'].includes(n)) return true
  return /^x-[a-z0-9-]+$/.test(n) && !/method|override|forwarded/.test(n)
}
export function checkSecretCall(args: Record<string, unknown>, policy: CallPolicy) {
  const call = callArguments.parse(args)
  if (!policy.methods.includes(call.method)) throw Error('Method outside the call policy')
  if (!call.path.startsWith('/') || !safePath(call.path)) throw Error('Invalid path')
  if (!policy.paths.some((p) => within(call.path, p))) throw Error('Path outside the call policy')
  if (Object.keys(call.query ?? {}).length > 50) throw Error('Too many query fields')
  const headers = Object.keys(call.headers ?? {})
  if (headers.length > 20 || !headers.every((h) => callerHeader(h, policy.header)))
    throw Error('Header not allowed')
  if (new Set(headers.map((h) => h.toLowerCase())).size !== headers.length)
    throw Error('Header given twice')
  if (call.body !== undefined && call.body_base64 !== undefined) throw Error('Give one body')
  const body =
    call.body_base64 !== undefined
      ? Buffer.from(call.body_base64, 'base64')
      : call.body !== undefined
        ? Buffer.from(call.body, 'utf8')
        : undefined
  if (body && call.method === 'GET') throw Error('A GET call has no body')
  if (body && body.length > policy.max_request_bytes) throw Error('Body too large')
  return { call, body, text: body ? shownText(body) : '' }
}
export const shownBodyMax = 16384
// The body as text an owner can read, or null when it cannot be shown in full: not UTF-8, holding control characters
// other than tab and line breaks or ones that reorder text on screen, or over 16 KiB.
function shownText(body: Buffer): string | null {
  if (body.length > shownBodyMax) return null
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body)
  } catch {
    return null
  }
  return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f‪-‮⁦-⁩]/.test(text) ? null : text
}
// A body nobody could inspect is sent only where the owner chose to approve such writes unseen.
export const opaqueWrite = (args: Record<string, unknown>, policy: CallPolicy) =>
  checkSecretCall(args, policy).text === null && !policy.opaque_writes
export function secretCallRequest(args: Record<string, unknown>, secret: string, policy: CallPolicy) {
  const { call, body, text } = checkSecretCall(args, policy)
  if (text === null && !policy.opaque_writes) throw Error('Body cannot be shown for approval')
  // The key travels in its one header only; a key that could not be sent as a header value is refused, not sent.
  if (!/^[\x21-\x7e]{1,4096}$/.test(secret)) throw Error('Invalid stored key')
  const url = new URL(call.path, policy.origin)
  if (url.origin !== policy.origin || url.pathname !== call.path || url.search || url.hash)
    throw Error('Invalid path')
  for (const [k, v] of Object.entries(call.query ?? {})) url.searchParams.set(k, v)
  const headers: Record<string, string> = { 'User-Agent': 'OpenPassword/0.2' }
  for (const [k, v] of Object.entries(call.headers ?? {})) headers[k.toLowerCase()] = v
  headers[policy.header] = policy.prefix + secret
  return {
    url,
    init: {
      method: call.method,
      headers,
      body: body ? new Uint8Array(body) : undefined,
      redirect: 'error' as const,
      signal: AbortSignal.timeout(60000),
    },
  }
}
const valueMax = 500
// A long value is cut for display, saying so with its full length and the start of its digest, so two values that
// differ only past the cut still look different.
function shown(v: string) {
  return v.length <= valueMax
    ? v
    : v.slice(0, valueMax) +
        ' … [cut: ' +
        v.length +
        ' characters, sha256 ' +
        createHash('sha256').update(v).digest('hex').slice(0, 16) +
        ']'
}
// What the owner sees before a call is approved: every query and header value the agent gave, and the body itself when
// it is text of at most 16 KiB (JSON laid out to read). Otherwise its size and digest. Never the key, which is added
// only when the request is sent.
export function secretCallPreview(args: Record<string, unknown>, policy: CallPolicy) {
  const { call, body, text } = checkSecretCall(args, policy)
  const sorted = (r: Record<string, string> | undefined, lower = false) =>
    Object.fromEntries(
      Object.entries(r ?? {})
        .map(([k, v]) => [lower ? k.toLowerCase() : k, shown(v)])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    )
  let format: 'json' | 'text' | null = null,
    content: string | null = null
  if (body && text !== null) {
    content = text
    format = 'text'
    try {
      const pretty = JSON.stringify(JSON.parse(text), null, 2)
      if (Buffer.byteLength(pretty) <= shownBodyMax) {
        content = pretty
        format = 'json'
      }
    } catch {}
  }
  return {
    schema: 'secret-call/1',
    method: call.method,
    origin: policy.origin,
    path: call.path,
    query: sorted(call.query),
    headers: sorted(call.headers, true),
    body_bytes: body?.length ?? 0,
    body_sha256: body ? createHash('sha256').update(body).digest('hex') : null,
    body_shown: !body || text !== null,
    body_format: format,
    body_text: content,
  }
}
// The response headers handed back; everything else, cookies included, is dropped.
export const secretCallResponseHeaders = [
  'content-type',
  'content-length',
  'retry-after',
  'x-request-id',
  'request-id',
]

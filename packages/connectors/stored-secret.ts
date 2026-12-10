import { z } from 'zod'
import { createHash } from 'node:crypto'
// A stored key is used only through the broker: the owner names one HTTPS origin, the header the key goes in, the
// methods and the path prefixes, and an agent's call is checked against them. The agent never receives the key.
export const secretCallOperation = 'stored_secret.call'
// The exception path: the key itself goes to one enrolled host, for a program that must hold it. Off per connection until
// the owner allows it; every reveal is an event and, unless the grant has an allowance, waits for the owner.
export const secretRevealOperation = 'stored_secret.reveal'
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
  .refine((p) => normalPath(p) !== null, 'Give each path as a plain prefix starting with /')
// The x- headers a caller may name, in lower case. Never one that asks the service to treat the call as another method
// or that claims to have been forwarded, which could turn an unapproved read into a write or stand in for the caller.
const callerHeaderName = z
  .string()
  .regex(/^x-[a-z0-9-]{1,62}$/, 'Name each caller header in lower case, starting with x-')
  .refine((h) => !/method|override|forwarded/.test(h), 'That header cannot be sent by a caller')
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
    // The x- headers a caller may send besides content-type, accept and accept-language. None unless named here.
    headers: z.array(callerHeaderName).max(20).default([]),
    max_request_bytes: z.number().int().min(0).max(10 * MiB).default(MiB),
    max_response_bytes: z.number().int().min(1).max(50 * MiB).default(10 * MiB),
    // With this set the owner may approve a write that cannot be shown in full (a body that is binary or not plain text,
    // or more than 16 KiB of query, headers and body together), seeing the size and digest of what is not shown.
    opaque_writes: z.boolean().default(false),
  })
  .strict()
  .refine((p) => !p.headers.includes(p.header.toLowerCase()), 'A caller may never send the key header')
  .transform((p) => ({
    ...p,
    methods: [...new Set(p.methods)],
    paths: [...new Set(p.paths.map((x) => normalPath(x) ?? x))],
    headers: [...new Set(p.headers)],
  }))
export type CallPolicy = z.output<typeof callPolicy>
// A path in the one form it is matched and sent in, so the policy is checked against what the service will see: an
// encoded letter, digit, '-', '_' or '~' is decoded; an encoded dot, slash, backslash, percent, control character or
// other reserved character is refused, since a service may decode it into a separator or a dot segment; any other
// encoding (a space, a byte of a UTF-8 character) is kept, in upper case. Then no dot segment, no doubled slash and
// nothing outside a path. Null when refused. Matching is case-sensitive.
export function normalPath(path: string): string | null {
  // No literal ';': servlet-style services read '/..;/' as '/../', so path parameters could step out of a prefix.
  if (!/^\/[A-Za-z0-9\-._~!$&'()*+,=:@/%]*$/.test(path) || /%(?![0-9A-Fa-f]{2})/.test(path)) return null
  let refused = false
  const out = path.replace(/%([0-9A-Fa-f]{2})/g, (encoded, hex: string) => {
    const code = parseInt(hex, 16),
      ch = String.fromCharCode(code)
    if (/^[A-Za-z0-9_~-]$/.test(ch)) return ch
    if (code < 0x20 || code === 0x7f || /^[.%\\:/?#[\]@!$&'()*+,;=]$/.test(ch)) refused = true
    return encoded.toUpperCase()
  })
  if (refused || out.includes('//') || out.includes('\\')) return null
  // A dot segment is refused however it is dressed: '.', '..', or either followed by a parameter.
  return out.split('/').some((segment) => /^\.\.?(?:[;,=].*)?$/.test(segment)) ? null : out
}
// A prefix matches at a segment boundary, so /v1/text never admits /v1/text-admin.
const within = (path: string, prefix: string) =>
  path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : prefix + '/')
const headerValue = z.string().max(1000).regex(/^[\x20-\x7e]*$/)
const callArguments = z
  .object({
    method: z.enum(secretCallMethods),
    path: z.string().min(1).max(2048),
    query: z.record(z.string().regex(/^[\x21-\x7e]{1,100}$/), z.string().max(2000)).optional(),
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
function callerHeader(name: string, policy: CallPolicy) {
  const n = name.toLowerCase()
  if (n === policy.header.toLowerCase()) return false
  if (['content-type', 'accept', 'accept-language'].includes(n)) return true
  return policy.headers.includes(n) && !/method|override|forwarded/.test(n)
}
export function checkSecretCall(args: Record<string, unknown>, policy: CallPolicy) {
  const given = callArguments.parse(args)
  if (!policy.methods.includes(given.method)) throw Error('Method outside the call policy')
  const path = normalPath(given.path)
  if (path === null) throw Error('Invalid path')
  // The normal form is what is matched, shown for approval and sent.
  const call = { ...given, path }
  if (!policy.paths.some((p) => within(call.path, p))) throw Error('Path outside the call policy')
  if (Object.keys(call.query ?? {}).length > 50) throw Error('Too many query fields')
  const headers = Object.keys(call.headers ?? {})
  if (headers.length > 20 || !headers.every((h) => callerHeader(h, policy)))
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
  return { call, body }
}
// What an approval may show of one write, in all: query, headers and body together.
export const shownMax = 16384
// Text an owner can read exactly as it is sent: UTF-8 without control characters other than tab and line breaks, and
// without characters that reorder text on screen. Anything else is not shown.
const unreadable = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f‪-‮⁦-⁩]/
function readable(bytes: Buffer): string | null {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
  return unreadable.test(text) ? null : text
}
const sha256 = (v: string | Buffer) => createHash('sha256').update(v).digest('hex')
// A value that is not shown is named by its size and digest.
export type Unshown = { bytes: number; sha256: string }
// What the owner sees before a write is approved: every query and header value and the body exactly as they are sent,
// for as much as fits in 16 KiB together, and the size and sha256 of anything that does not fit or cannot be read. Never
// the key, which is added only when the request is sent.
function view(call: SecretCall, body: Buffer | undefined) {
  let left = shownMax,
    opaque = false
  const take = (k: string, v: string): string | Unshown => {
    const size = Buffer.byteLength(k) + Buffer.byteLength(v)
    if (size <= left && !unreadable.test(v)) {
      left -= size
      return v
    }
    opaque = true
    return { bytes: Buffer.byteLength(v), sha256: sha256(v) }
  }
  const values = (r: Record<string, string> | undefined, lower: boolean) =>
    Object.fromEntries(
      Object.entries(r ?? {})
        .map(([k, v]): [string, string] => [lower ? k.toLowerCase() : k, v])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, take(k, v)]),
    )
  const query = values(call.query, false),
    headers = values(call.headers, true)
  let text: string | null = null
  if (body) {
    const t = body.length <= left ? readable(body) : null
    if (t === null) opaque = true
    else text = t
  }
  return {
    query,
    headers,
    body_bytes: body?.length ?? 0,
    body_sha256: body ? sha256(body) : null,
    body_shown: !body || text !== null,
    body_text: text,
    opaque,
  }
}
// A write with anything the owner could not read is sent only where the owner chose to approve such writes unseen. A
// read is never held for approval, so this does not apply to it.
export function opaqueWrite(args: Record<string, unknown>, policy: CallPolicy) {
  const { call, body } = checkSecretCall(args, policy)
  return call.method !== 'GET' && view(call, body).opaque && !policy.opaque_writes
}
export function secretCallRequest(args: Record<string, unknown>, secret: string, policy: CallPolicy) {
  const { call, body } = checkSecretCall(args, policy)
  if (call.method !== 'GET' && view(call, body).opaque && !policy.opaque_writes)
    throw Error('Write cannot be shown for approval')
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
export function secretCallPreview(args: Record<string, unknown>, policy: CallPolicy) {
  const { call, body } = checkSecretCall(args, policy)
  return {
    schema: 'secret-call/1',
    method: call.method,
    origin: policy.origin,
    path: call.path,
    ...view(call, body),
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

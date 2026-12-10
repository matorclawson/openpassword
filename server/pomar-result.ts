// The one validation policy for bytes a `pomar.result/v1` signing key may sign (SIGNING-OPERATION-NOTE.md r4 to r9).
// Fail closed, in this order: size, UTF-8, strict parse (no duplicate members, no trailing content), the bytes must equal
// their own canonical encoding (sorted keys at every level, no whitespace, no HTML escaping, numbers as written), then
// the member rules from the checked-in table. The bytes that were validated are the bytes that are signed: nothing is
// re-serialised for signing.
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

type Spec = { t: string; req?: boolean }
type Table = { table_revision: string; schema: string; max_bytes: number; types: Record<string, Record<string, Spec>> }
const path = new URL('../validator/pomar-result-v1.json', import.meta.url)
const raw = readFileSync(path)
const table = JSON.parse(raw.toString('utf8')) as Table
// Recorded in the audit event of every signing, so a signature names the rules that allowed it.
export const pomarResultValidator = {
  revision: table.table_revision,
  table_sha256: createHash('sha256').update(raw).digest('hex'),
}

type J =
  | { k: 'obj'; m: Map<string, J> }
  | { k: 'arr'; a: J[] }
  | { k: 'str'; v: string }
  | { k: 'num'; lex: string }
  | { k: 'bool'; v: boolean }
  | { k: 'null' }
export class Refusal extends Error {}
const refuse = (reason: string): never => {
  throw new Refusal(reason)
}

// A strict RFC 8259 parser that keeps each number as it was written.
function parse(text: string): J {
  let i = 0
  const ws = () => {
    // Insignificant whitespace is parsed, then refused by the canonical check: it is not part of the signed form.
    while (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r') i++
  }
  const value = (depth: number): J => {
    if (depth > 8) refuse('nested too deeply')
    ws()
    const c = text[i]
    if (c === '{') {
      i++
      const m = new Map<string, J>()
      ws()
      if (text[i] === '}') return (i++, { k: 'obj', m })
      for (;;) {
        ws()
        if (text[i] !== '"') refuse('malformed JSON')
        const key = string()
        if (m.has(key)) refuse('duplicate member ' + JSON.stringify(key))
        ws()
        if (text[i++] !== ':') refuse('malformed JSON')
        m.set(key, value(depth + 1))
        ws()
        const d = text[i++]
        if (d === '}') return { k: 'obj', m }
        if (d !== ',') refuse('malformed JSON')
      }
    }
    if (c === '[') {
      i++
      const a: J[] = []
      ws()
      if (text[i] === ']') return (i++, { k: 'arr', a })
      for (;;) {
        a.push(value(depth + 1))
        ws()
        const d = text[i++]
        if (d === ']') return { k: 'arr', a }
        if (d !== ',') refuse('malformed JSON')
      }
    }
    if (c === '"') return { k: 'str', v: string() }
    if (text.startsWith('true', i)) return (i += 4, { k: 'bool', v: true })
    if (text.startsWith('false', i)) return (i += 5, { k: 'bool', v: false })
    if (text.startsWith('null', i)) return (i += 4, { k: 'null' })
    const n = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(text.slice(i, i + 400))
    if (!n) return refuse('malformed JSON')
    i += n[0].length
    return { k: 'num', lex: n[0] }
  }
  const string = (): string => {
    i++
    let out = ''
    for (;;) {
      const c = text[i++]
      if (c === undefined) refuse('malformed JSON')
      if (c === '"') return out
      if (c.charCodeAt(0) < 0x20) refuse('control character in a string')
      if (c !== '\\') {
        out += c
        continue
      }
      const e = text[i++]
      const simple: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }
      if (e !== undefined && e in simple) out += simple[e]
      else if (e === 'u') {
        const h = /^[0-9a-fA-F]{4}$/.test(text.slice(i, i + 4)) ? text.slice(i, i + 4) : refuse('malformed JSON')
        i += 4
        out += String.fromCharCode(parseInt(h, 16))
      } else refuse('malformed JSON')
    }
  }
  const v = value(0)
  ws()
  if (i !== text.length) refuse('content after the document')
  return v
}

// Go's encoding/json without HTML escaping: `"` and `\` escaped, \n \r \t short, other control characters \u00xx,
// U+2028 and U+2029 escaped; everything else as written. A backspace or form feed is refused: Go versions write those
// two differently, so equality could not be promised.
function encodeString(s: string): string {
  let out = '"'
  for (const ch of s) {
    const c = ch.codePointAt(0)!
    if (c === 0x22) out += '\\"'
    else if (c === 0x5c) out += '\\\\'
    else if (c === 0x0a) out += '\\n'
    else if (c === 0x0d) out += '\\r'
    else if (c === 0x09) out += '\\t'
    else if (c === 0x08 || c === 0x0c) refuse('a string holds a control character whose written form differs between encoders')
    else if (c < 0x20) out += '\\u00' + c.toString(16).padStart(2, '0')
    else if (c === 0x2028 || c === 0x2029) out += '\\u' + c.toString(16)
    else if (c >= 0xd800 && c <= 0xdfff) refuse('a string holds an unpaired surrogate')
    else out += ch
  }
  return out + '"'
}
function canonical(j: J): string {
  switch (j.k) {
    case 'obj':
      return (
        '{' +
        [...j.m.keys()]
          .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
          .map((k) => encodeString(k) + ':' + canonical(j.m.get(k)!))
          .join(',') +
        '}'
      )
    case 'arr':
      return '[' + j.a.map(canonical).join(',') + ']'
    case 'str':
      return encodeString(j.v)
    case 'num':
      return j.lex
    case 'bool':
      return String(j.v)
    default:
      return 'null'
  }
}

const int64 = (lex: string) => lex !== '-0' && /^-?(0|[1-9][0-9]{0,18})$/.test(lex) && BigInt(lex) >= -(2n ** 63n) && BigInt(lex) < 2n ** 63n
const states = ['starting', 'running', 'stopping', 'exited', 'stopped', 'failed', 'lost', 'timed-out']
const hex64 = /^[0-9a-f]{64}$/
const rfc3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?Z$/
const names = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const text = (j: J, where: string) => (j.k === 'str' ? j.v : refuse(where + ' must be a string'))

function check(j: J, spec: string, where: string, size: { inputs: bigint }): void {
  const [kind, arg, max] = spec.split(':')
  switch (kind) {
    case 'string':
      if (text(j, where).length > 8192) refuse(where + ' is too long')
      return
    case 'const':
      if (arg === 'true' ? !(j.k === 'bool' && j.v) : !(j.k === 'str' && j.v === arg)) refuse(where + ' has the wrong value')
      return
    case 'strings': {
      if (j.k !== 'arr') refuse(where + ' must be an array of strings')
      const a = (j as Extract<J, { k: 'arr' }>).a
      if (arg && a.length > Number(arg)) refuse(where + ' has too many entries')
      a.forEach((x, n) => text(x, where + '[' + n + ']'))
      return
    }
    case 'state':
      if (!states.includes(text(j, where))) refuse(where + ' is not a known state')
      return
    case 'exit':
      if (j.k === 'null') return
      if (!(j.k === 'num' && int64(j.lex))) refuse(where + ' must be an integer written as an integer, or null')
      return
    case 'int':
      if (!(j.k === 'num' && int64(j.lex))) refuse(where + ' must be an integer written as an integer')
      return
    case 'float':
      // Only the two members the contract names may be a fraction or an exponent; the parser has already refused
      // anything that is not a JSON number.
      // Go writes a float as digits, an optional fraction and, for very small or large values, a lowercase e with a
      // sign and at least two digits (0.05, 1e-07, 1e+21), never a fraction ending in zero: nothing else is something its encoder produced.
      if (!(j.k === 'num' && /^-?(0|[1-9][0-9]*)(\.[0-9]*[1-9])?(e[+-][0-9]{2,})?$/.test(j.lex) && j.lex !== '-0'))
        refuse(where + ' must be a number as Go writes it')
      return
    case 'bool':
      if (j.k !== 'bool') refuse(where + ' must be true or false')
      return
    case 'hex64':
      if (!hex64.test(text(j, where))) refuse(where + ' must be 64 lowercase hex characters')
      return
    case 'hex64orEmpty':
      if (text(j, where) !== '' && !hex64.test(j.k === 'str' ? j.v : '')) refuse(where + ' must be empty or 64 lowercase hex characters')
      return
    case 'digest':
      if (!/^sha256:[0-9a-f]{64}$/.test(text(j, where))) refuse(where + ' must be sha256: and 64 lowercase hex characters')
      return
    case 'name':
      if (!names.test(text(j, where))) refuse(where + ' is not a valid name')
      return
    case 'outputStatus':
      if (!['ok', 'missing', 'over-cap'].includes(text(j, where))) refuse(where + ' is not a known status')
      return
    case 'rfc3339': {
      const m = rfc3339.exec(text(j, where))
      const ok = m && !Number.isNaN(Date.parse(m[0].slice(0, 19) + 'Z')) && new Date(m[0].slice(0, 19) + 'Z').toISOString().slice(0, 19) === m[0].slice(0, 19)
      if (!ok) refuse(where + ' must be an RFC 3339 UTC time')
      return
    }
    case 'obj':
      return members(j, arg, where, size)
    case 'arr': {
      if (j.k !== 'arr') refuse(where + ' must be an array')
      const a = (j as Extract<J, { k: 'arr' }>).a
      if (a.length > Number(max)) refuse(where + ' has too many entries')
      a.forEach((x, n) => members(x, arg, where + '[' + n + ']', size))
      return
    }
    default:
      throw Error('unknown rule ' + spec)
  }
}
function members(j: J, type: string, where: string, size: { inputs: bigint }): void {
  if (j.k !== 'obj') refuse(where + ' must be an object')
  const o = (j as Extract<J, { k: 'obj' }>).m,
    rules = table.types[type]
  for (const [name, spec] of Object.entries(rules)) if (spec.req && !o.has(name)) refuse(where + ' is missing ' + name)
  for (const [name, v] of o) {
    const spec = rules[name] ?? refuse(where + ' has a member the rules do not name: ' + name)
    check(v, spec.t, where + '.' + name, size)
  }
  if (type === 'input') size.inputs += BigInt((o.get('bytes') as { lex: string }).lex)
  if (type === 'output') {
    const ok = (o.get('status') as { v: string }).v === 'ok'
    if (ok !== (o.has('bytes') && o.has('sha256')) || (!ok && (o.has('bytes') || o.has('sha256'))))
      refuse(where + ' has bytes and a digest only when its status is ok')
  }
}

// Returns nothing when the bytes may be signed; throws a Refusal naming the rule otherwise.
export function validatePomarResult(bytes: Uint8Array): void {
  if (bytes.length > table.max_bytes) refuse('the document is larger than ' + table.max_bytes + ' bytes')
  if (bytes.length === 0) refuse('the document is empty')
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) refuse('the document starts with a byte-order mark')
  let str: string
  try {
    str = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return refuse('the document is not valid UTF-8')
  }
  const doc = parse(str)
  if (doc.k !== 'obj') refuse('the document is not an object')
  // The bytes signed are the bytes validated: they must be exactly their own canonical form.
  if (Buffer.compare(Buffer.from(canonical(doc)), Buffer.from(bytes)) !== 0)
    refuse('the document is not in canonical form (sorted keys, no whitespace, no HTML escaping, no trailing newline)')
  const size = { inputs: 0n }
  members(doc, 'top', 'result', size)
  if (size.inputs > 32n * 1048576n) refuse('the inputs total more than 32 MiB')
}

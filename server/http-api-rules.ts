// Which calls a connected HTTP API allows. A call that no rule names is refused.
export const methods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
export type Method = (typeof methods)[number]
export type Rule = { method: Method; path: string; mode: 'allow' | 'ask' }

// The characters a path writes as themselves. Escaping one of them would give the same address a second spelling.
const literal = /[A-Za-z0-9\-._~!$&'()*+,=:@]/

// A path as it is sent, without its query, in the one spelling accepted: an escape is upper-case and stands only for a
// byte that cannot be written as itself. A2 sends exactly these characters. Anything a server could read as another
// path than the one matched here is refused: dot and empty segments, backslashes, path parameters, controls, and the
// escapes of each of these and of `/` and `%`.
export function plainPath(path: string) {
  if (!/^\/[A-Za-z0-9\-._~!$&'()*+,=:@%/]*$/.test(path) || /%(?![0-9A-F]{2})/.test(path)) return false
  for (const [, hex] of path.matchAll(/%([0-9A-F]{2})/g)) {
    const byte = parseInt(hex, 16),
      char = String.fromCharCode(byte)
    if (byte < 0x20 || byte === 0x7f || (byte < 0x7f && (literal.test(char) || '/\\%;'.includes(char)))) return false
  }
  const parts = path.slice(1).split('/')
  // One trailing slash is part of some APIs' addresses.
  if (parts.at(-1) === '') parts.pop()
  return parts.every((part) => part !== '' && part !== '.' && part !== '..')
}

// A rule's path is a plain path where `*` stands for one segment and a final `**` for one or more.
export function rulePath(pattern: string) {
  const parts = pattern.split('/')
  return (
    plainPath(pattern) &&
    parts.every((part, at) => (part === '**' ? at === parts.length - 1 : part === '*' || !part.includes('*')))
  )
}

// A trailing slash is not told apart: many servers answer both spellings with the same thing.
function matches(pattern: string, path: string) {
  const want = pattern.replace(/(?<=.)\/$/, '').split('/'),
    got = path.replace(/(?<=.)\/$/, '').split('/')
  const rest = want.at(-1) === '**'
  if (rest) want.pop()
  if (rest ? got.length <= want.length : got.length !== want.length) return false
  return want.every((part, at) => (part === '*' ? got[at] !== '' : part === got[at]))
}

// `ask` wins over `allow` when both match, so a broad allow cannot undo a narrower question. A question also ignores
// letter case, since some servers do: asking once too often is the safe side.
export function decide(rules: Rule[], method: string, path: string): 'allow' | 'ask' | 'refuse' {
  if (!plainPath(path)) return 'refuse'
  const found = (mode: Rule['mode'], same: (text: string) => string) =>
    rules.some((rule) => rule.mode === mode && rule.method === method && matches(same(rule.path), same(path)))
  const asks = found('ask', (text) => text.toLowerCase())
  if (found('allow', (text) => text)) return asks ? 'ask' : 'allow'
  // Without an allow that matches as written, only a question that matches as written stands.
  return found('ask', (text) => text) ? 'ask' : 'refuse'
}

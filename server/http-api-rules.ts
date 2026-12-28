// Which calls a connected HTTP API allows. A call that no rule names is refused.
export const methods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
export type Method = (typeof methods)[number]
export type Rule = { method: Method; path: string; mode: 'allow' | 'ask' }

// A path as it is sent, without its query. Anything a server could read as another path than the one matched here is
// refused: dot and empty segments, backslashes, path parameters, and the encodings of each of these.
export function plainPath(path: string) {
  if (!/^\/[A-Za-z0-9\-._~!$&'()*+,=:@%/]*$/.test(path) || /%(?![0-9a-f]{2})|%(2e|2f|5c|00|25|3b)/i.test(path)) return false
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

function matches(pattern: string, path: string) {
  const want = pattern.split('/'),
    got = path.split('/')
  const rest = want.at(-1) === '**'
  if (rest) want.pop()
  if (rest ? got.length <= want.length || got[want.length] === '' : got.length !== want.length) return false
  return want.every((part, at) => (part === '*' ? got[at] !== '' : part === got[at]))
}

// `ask` wins over `allow` when both match, so a broad allow cannot undo a narrower question.
export function decide(rules: Rule[], method: string, path: string): 'allow' | 'ask' | 'refuse' {
  if (!plainPath(path)) return 'refuse'
  const found = rules.filter((rule) => rule.method === method && matches(rule.path, path))
  if (!found.length) return 'refuse'
  return found.some((rule) => rule.mode === 'ask') ? 'ask' : 'allow'
}

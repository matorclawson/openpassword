// How long an agent may get the key at a time. "Signing only" is the release-signing rule: one use at a time, each one asked.
export const lengths = [
  { id: '1', label: '1h', hours: 1 },
  { id: '8', label: '8h', hours: 8 },
  { id: '24', label: '24h', hours: 24 },
  { id: '168', label: '7d', hours: 168 },
  { id: 'signing', label: 'Signing only', hours: 0 },
] as const

// The name an agent asks for, from the item's title: letters, digits and dashes.
export const askName = (title: string) =>
  title
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100) || 'key'

// How long the one-click grant allows at a time.
export const quickHours = 8

// Who can be allowed with one click: agents the owner has approved before (the server takes no others), the latest askers
// first, three at most. An agent is its computer, name and key together. One that already has a rule for this item, or a rule
// under this name for any item, is left to the Give access drawer and the Approvals page. A release signing key is never
// offered here: each of its uses is approved.
export function quickGrants<
  R extends {
    id: string
    state: string
    agent: string
    key_fingerprint: string
    host: { id: string }
  },
>(
  requests: R[],
  rules: {
    item?: { id: string } | null
    name: string
    agent: string
    key_fingerprint: string
    host: { id: string }
  }[],
  itemId: string,
  name: string,
  category?: string,
) {
  if (category === 'release_signing_key') return []
  const who = (x: { agent: string; key_fingerprint: string; host: { id: string } }) =>
    JSON.stringify([x.host.id, x.key_fingerprint, x.agent])
  const have = new Set(rules.filter((r) => r.item?.id === itemId || r.name === name).map(who))
  const askers = new Map<string, R>()
  for (const r of requests) {
    if (r.state !== 'approved' && r.state !== 'revoked') continue
    if (!askers.has(who(r)) && !have.has(who(r))) askers.set(who(r), r)
  }
  return [...askers.values()].slice(0, 3)
}

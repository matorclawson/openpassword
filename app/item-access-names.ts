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

// Who can be allowed with one click: agents the owner approved before, the latest askers first, three at most. `requests` is
// newest first, as the server lists them. An agent is its computer and name, under the key of its newest request only, so a
// key it has replaced is never offered. Its newest decided request under that key has to be an approval, still running or
// run out: one the owner revoked or denied is not offered, nor is one whose computer has been removed. One that already has a rule for this
// item, or a rule under this name for any item, is left to Give access and Approvals. A release signing key is never offered
// here: each of its uses is approved.
export function quickGrants<
  R extends {
    id: string
    state: string
    expires_at: string | null
    host_connected: boolean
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
  const recipient = (x: { agent: string; key_fingerprint: string; host: { id: string } }) =>
    JSON.stringify([x.host.id, x.key_fingerprint, x.agent])
  const have = new Set(rules.filter((r) => r.item?.id === itemId || r.name === name).map(recipient))
  const currentKey = new Map<string, string>()
  const decided = new Set<string>()
  const offered: R[] = []
  for (const r of requests) {
    const agent = JSON.stringify([r.host.id, r.agent])
    if (!currentKey.has(agent)) currentKey.set(agent, r.key_fingerprint)
    // Still waiting, or lapsed unanswered: nobody has decided anything by it.
    const undecided = r.state === 'waiting' || (r.state === 'expired' && r.expires_at === null)
    if (undecided || decided.has(agent) || currentKey.get(agent) !== r.key_fingerprint) continue
    decided.add(agent)
    const approved = r.state === 'approved' || r.state === 'expired'
    if (approved && r.host_connected && !have.has(recipient(r))) offered.push(r)
  }
  return offered.slice(0, 3)
}

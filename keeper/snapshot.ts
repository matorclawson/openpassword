// The signed, complete list a host's keeper reads from the broker: the leases the host should hold, each with the user
// to make and the time it ends. It is accepted whole or not at all; anything else is ignored and counted, never read as
// an empty list. See server/ssh-broker.ts for how the broker makes it.
import { createPublicKey, verify, type KeyObject } from 'node:crypto'

export const SNAPSHOT_CONTEXT = 'OpenPassword.ssh.snapshot.1\n'
// An issue time further than this from the keeper's clock, either way, is not accepted.
export const SKEW_SECONDS = 300
// The highest list number either side uses. The broker takes it back as `seen` and gives no higher one.
export const SEQUENCE_MAX = 4503599627370496
const MAX_TEXT = 65536
const MAX_ENTRIES = 64
// A lease's disk quota, as the broker fixed it when the lease was asked for. The broker's bounds, repeated here so that a
// list cannot ask the host for more than any target may have.
export const QUOTA_BYTES_MAX = 64 * 1024 ** 3
export const QUOTA_FILES_MAX = 10_000_000

// `bytes` and `files`: the lease user's quota on the lease volume (Linux), and what admission sets aside for it.
// `group`: for a deploy target only, the host group the lease user joins (always op-deploy-*).
export type Wanted = { lease: string; user: string; end: number; bytes: number; files: number; group?: string }
export const groupPattern = /^op-deploy-[a-z0-9-]{1,22}$/
// A lease the broker still counts as possibly on the host and no longer wants: verify it gone and report it.
export type Cleanup = { lease: string; user: string }
export type Snapshot = { host: string; sequence: number; issued: number; wanted: Wanted[]; cleanup: Cleanup[] }
export type Rejection = 'envelope' | 'signature' | 'encoding' | 'host' | 'sequence' | 'time' | 'entry'
export type Read = { ok: true; snapshot: Snapshot } | { ok: false; reason: Rejection }

export const userPattern = /^op-[a-z2-7]{12}$/
const leasePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, (x as Record<string, unknown>)[k]]),
        )
      : x,
  )

const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)
const exactly = (x: unknown, keys: string[]): x is Record<string, unknown> =>
  record(x) && Object.keys(x).length === keys.length && keys.every((k) => Object.hasOwn(x, k))
const positive = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0

// The public key the owner pinned on the host, as the 32 bytes the broker shows for a target (base64url).
export function pinnedKey(x: string): KeyObject {
  if (!/^[A-Za-z0-9_-]{43}$/.test(x)) throw Error('Expected the target snapshot key')
  return createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x } })
}

export function readSnapshot(
  envelope: unknown,
  expect: { key: KeyObject; host: string; lastSequence: number; now: number },
): Read {
  const no = (reason: Rejection): Read => ({ ok: false, reason })
  if (!exactly(envelope, ['sequence', 'snapshot', 'signature'])) return no('envelope')
  const { sequence, snapshot: text, signature } = envelope
  if (
    !positive(sequence) ||
    typeof text !== 'string' ||
    text.length > MAX_TEXT ||
    typeof signature !== 'string' ||
    !/^[A-Za-z0-9_-]{86}$/.test(signature)
  )
    return no('envelope')
  // The signature first: nothing in an unsigned text is read.
  if (!verify(null, Buffer.from(SNAPSHOT_CONTEXT + text), expect.key, Buffer.from(signature, 'base64url')))
    return no('signature')
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return no('encoding')
  }
  // Exact encoding: the canonical form of what was read is the text that was signed, so no duplicate key, extra
  // space or second spelling can mean something else to another reader.
  if (!exactly(body, ['cleanup', 'host', 'issued', 'sequence', 'v', 'wanted']) || body.v !== 3 || canonical(body) !== text)
    return no('encoding')
  if (body.host !== expect.host) return no('host')
  if (!positive(body.sequence) || body.sequence > SEQUENCE_MAX || body.sequence !== sequence || body.sequence <= expect.lastSequence)
    return no('sequence')
  if (!positive(body.issued) || Math.abs(Math.floor(expect.now / 1000) - body.issued) > SKEW_SECONDS) return no('time')
  if (!Array.isArray(body.wanted) || body.wanted.length > MAX_ENTRIES) return no('entry')
  if (!Array.isArray(body.cleanup) || body.cleanup.length > MAX_ENTRIES) return no('entry')
  const wanted: Wanted[] = [],
    users = new Set<string>()
  let previous = ''
  for (const entry of body.wanted as unknown[]) {
    if (
      !(
        exactly(entry, ['bytes', 'end', 'files', 'lease', 'user']) ||
        (exactly(entry, ['bytes', 'end', 'files', 'group', 'lease', 'user']) &&
          typeof entry.group === 'string' &&
          groupPattern.test(entry.group))
      ) ||
      !positive(entry.end) ||
      !positive(entry.bytes) ||
      entry.bytes > QUOTA_BYTES_MAX ||
      !positive(entry.files) ||
      entry.files > QUOTA_FILES_MAX ||
      typeof entry.lease !== 'string' ||
      !leasePattern.test(entry.lease) ||
      typeof entry.user !== 'string' ||
      !userPattern.test(entry.user) ||
      // Entries are in lease order, which also makes every lease appear once; a user belongs to one lease.
      entry.lease <= previous ||
      users.has(entry.user)
    )
      return no('entry')
    previous = entry.lease
    users.add(entry.user)
    wanted.push({
      lease: entry.lease,
      user: entry.user,
      end: entry.end,
      bytes: entry.bytes,
      files: entry.files,
      ...(entry.group === undefined ? {} : { group: entry.group as string }),
    })
  }
  const cleanup: Cleanup[] = [],
    listed = new Set(wanted.map((w) => w.lease))
  previous = ''
  for (const entry of body.cleanup as unknown[]) {
    if (
      !exactly(entry, ['lease', 'user']) ||
      typeof entry.lease !== 'string' ||
      !leasePattern.test(entry.lease) ||
      typeof entry.user !== 'string' ||
      !userPattern.test(entry.user) ||
      entry.lease <= previous ||
      listed.has(entry.lease) ||
      users.has(entry.user)
    )
      return no('entry')
    previous = entry.lease
    users.add(entry.user)
    cleanup.push({ lease: entry.lease, user: entry.user })
  }
  return { ok: true, snapshot: { host: body.host as string, sequence, issued: body.issued, wanted, cleanup } }
}

// Candidate for the proposed raw SHA256SUMS profile. Not connected to production admission.
// Callers must independently authenticate the key, policy, complete expected set and artifact custody.
import { createHash, verify, type KeyObject } from 'node:crypto'

export type ExpectedArtifact = { name: string; sha256: string; size: number }
const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const digestPattern = /^[a-f0-9]{64}$/

export function verifyUpgradeChecksums(
  raw: Uint8Array,
  signature: Uint8Array,
  key: KeyObject,
  expected: ExpectedArtifact[],
  artifacts: ReadonlyMap<string, Uint8Array>,
): boolean {
  try {
    if (raw.byteLength === 0 || raw.byteLength > 65536 || signature.byteLength !== 64 ||
        key.type !== 'public' || key.asymmetricKeyType !== 'ed25519' ||
        !verify(null, raw, key, signature) || expected.length === 0 || expected.length > 128) return false
    // Verify only canonical ASCII bytes, with a mandatory final LF and exact two-space separator.
    if (raw.some((b) => b > 0x7f)) return false
    const text = Buffer.from(raw).toString('ascii')
    if (!text.endsWith('\n')) return false
    const lines = text.slice(0, -1).split('\n')
    if (lines.length !== expected.length || artifacts.size !== expected.length) return false
    const byName = new Map<string, ExpectedArtifact>()
    const folded = new Set<string>()
    for (const item of expected) {
      if (!namePattern.test(item.name) || !digestPattern.test(item.sha256) ||
          !Number.isSafeInteger(item.size) || item.size < 0 || byName.has(item.name) ||
          folded.has(item.name.toLowerCase())) return false
      folded.add(item.name.toLowerCase())
      byName.set(item.name, item)
    }
    let previous = ''
    for (const line of lines) {
      const match = /^([a-f0-9]{64})  ([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/.exec(line)
      if (!match || match[2] <= previous) return false
      const [, sha, name] = match
      const item = byName.get(name), bytes = artifacts.get(name)
      if (!item || !bytes || sha !== item.sha256 || bytes.byteLength !== item.size ||
          createHash('sha256').update(bytes).digest('hex') !== sha) return false
      previous = name
    }
    return true
  } catch {
    return false
  }
}

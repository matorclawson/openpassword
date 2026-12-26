// The signed description of a release: what the console reads to know which commit and archive to ask for. The root unit
// still checks the archive's own signature (deploy/upgrade-apply.ts); this only replaces how those values are found.
import { verify, type KeyObject } from 'node:crypto'

export const manifestSchema = 'zeo.release-manifest/v1'
export const product = 'openpassword'
export const manifestName = 'MANIFEST.json'
// From this version a release without a signed manifest cannot be installed from the console.
export const manifestFrom = '0.5.15'
export const platforms = ['linux-arm64', 'linux-x64'] as const
export type Platform = (typeof platforms)[number]
export type Artifact = { file: string; sha256: string; sig_file: string }
export type Manifest = {
  schema: typeof manifestSchema
  product: typeof product
  version: string
  commit: string
  released_at: string
  artifacts: Partial<Record<Platform, Artifact>>
}

export const archiveName = (version: string, platform: Platform) => `openpassword-${version}-${platform}.tar.gz`
export function atLeast(version: string, floor: string) {
  const [x, y] = [version, floor].map((v) => v.split('.').map(Number))
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]
  return true
}

// Base64 Ed25519 over the exact bytes, as the archive signature is written.
export const signedBy = (key: KeyObject, bytes: Buffer, signature: string) =>
  verify(null, bytes, key, Buffer.from(signature.trim(), 'base64'))

const members = (value: unknown, names: string[], what: string) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw Error(what + ' is not an object')
  const keys = Object.keys(value)
  if (keys.length !== names.length || !names.every((n) => keys.includes(n)))
    throw Error(what + ' does not have exactly: ' + names.join(', '))
  return value as Record<string, unknown>
}
const matching = (value: unknown, pattern: RegExp, what: string) => {
  if (typeof value !== 'string' || !pattern.test(value)) throw Error(what + ' is not valid')
  return value
}

// Exactly the members of version 1, or the reason it is not one.
export function parseManifest(text: string): Manifest {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw Error('The manifest is not JSON')
  }
  const m = members(value, ['schema', 'product', 'version', 'commit', 'released_at', 'artifacts'], 'The manifest')
  if (m.schema !== manifestSchema) throw Error('Unknown manifest version')
  if (m.product !== product) throw Error('The manifest is for another product')
  const version = matching(m.version, /^\d+\.\d+\.\d+$/, 'version')
  matching(m.commit, /^[a-f0-9]{40}$/, 'commit')
  matching(m.released_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/, 'released_at')
  if (typeof m.artifacts !== 'object' || m.artifacts === null || Array.isArray(m.artifacts))
    throw Error('artifacts is not an object')
  const entries = Object.entries(m.artifacts)
  if (!entries.length) throw Error('The manifest lists no artifact')
  for (const [platform, entry] of entries) {
    if (!(platforms as readonly string[]).includes(platform)) throw Error('Unknown platform: ' + platform)
    const a = members(entry, ['file', 'sha256', 'sig_file'], platform)
    const name = archiveName(version, platform as Platform)
    if (a.file !== name || a.sig_file !== name + '.sig') throw Error(platform + ' does not name ' + name + ' and its signature')
    matching(a.sha256, /^[a-f0-9]{64}$/, platform + ' sha256')
  }
  return m as unknown as Manifest
}

export function buildManifest(
  version: string,
  commit: string,
  releasedAt: string,
  digests: Partial<Record<Platform, string>>,
) {
  const artifacts = Object.fromEntries(
    Object.entries(digests).map(([platform, sha256]) => {
      const file = archiveName(version, platform as Platform)
      return [platform, { file, sha256, sig_file: file + '.sig' }]
    }),
  )
  const text =
    JSON.stringify(
      { schema: manifestSchema, product, version, commit, released_at: releasedAt, artifacts },
      null,
      2,
    ) + '\n'
  parseManifest(text)
  return text
}

// Consoles up to 0.5.14 read these lines from the release notes, so publishing writes them.
export const noteLines = (manifest: Manifest) =>
  [
    'Release commit: ' + manifest.commit,
    ...Object.entries(manifest.artifacts).map(
      ([platform, a]) => `Archive digest (sha256, ${platform}): ${a!.sha256}`,
    ),
  ].join('\n') + '\n'

// How a 0.5.14 console reads the notes. Kept so that publishing can prove it still can.
export const legacyRead = (notes: string, arch: string) => ({
  commit: /^Release commit: ([a-f0-9]{40})\s*$/m.exec(notes)?.[1] ?? null,
  sha256:
    new RegExp('^Archive digest \\(sha256, linux-' + arch + '\\): ([a-f0-9]{64})\\s*$', 'm').exec(notes)?.[1] ?? null,
})

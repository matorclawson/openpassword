// What this running build is, for anyone who cannot open a shell on the host: the version, commit, tree and source
// epoch of the packaged release, read once from the RELEASE.json that scripts/package.sh puts at the root of the
// installed tree. The validation is that of the `OpenPassword-Release` header (server/release-identity.ts): the record
// and the package must name one version and the commit must have its shape. Nothing else in the file (paths, node and
// lockfile hashes) is ever reported.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// `packaged`: a release record that agrees with the package. `checkout`: no record at all. `invalid`: a record that is
// unreadable, of the wrong shape, or names another version than the package: the build is not what it says.
export type Build =
  | { state: 'packaged'; version: string; commit: string; tree: string | null; source_epoch: number | null }
  | { state: 'checkout'; version: string }
  | { state: 'invalid'; version: string }

const hex = /^[0-9a-f]{40}$/

export function readBuild(
  root = fileURLToPath(new URL('..', import.meta.url)),
  version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version as string,
): Build {
  let text: string
  try {
    text = readFileSync(join(root, 'RELEASE.json'), 'utf8')
  } catch (e) {
    // Only an absent file means a checkout; a file that cannot be read is a build that cannot say what it is.
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'checkout', version } : { state: 'invalid', version }
  }
  try {
    const meta = (JSON.parse(text) ?? {}) as Record<string, unknown>
    if (
      meta.name === 'openpassword' &&
      meta.version === version &&
      typeof meta.commit === 'string' &&
      hex.test(meta.commit)
    )
      return {
        state: 'packaged',
        version,
        commit: meta.commit,
        tree: typeof meta.tree === 'string' && hex.test(meta.tree) ? meta.tree : null,
        // A time no date can hold is as good as none.
        source_epoch:
          Number.isSafeInteger(meta.source_epoch) && Math.abs(meta.source_epoch as number) <= 8640000000000
            ? (meta.source_epoch as number)
            : null,
      }
  } catch {
    // Unreadable as a release record.
  }
  return { state: 'invalid', version }
}

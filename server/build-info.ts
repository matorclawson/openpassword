// What this running build is, for anyone who cannot open a shell on the host: the version, commit and tree of the
// packaged release, read once from the RELEASE.json that scripts/package.sh puts at the root of the installed tree.
// Nothing else in that file (paths, node and lockfile hashes) is ever reported.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export type Build = { version: string; commit: string; tree: string | null; source_epoch: number | null }

const hex = /^[0-9a-f]{40}$/

export function readBuild(
  root = fileURLToPath(new URL('..', import.meta.url)),
  fallbackVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version as string,
): Build {
  let meta: Record<string, unknown> | undefined
  try {
    meta = JSON.parse(readFileSync(join(root, 'RELEASE.json'), 'utf8'))
  } catch {
    // A checkout, not a packaged release.
  }
  if (!meta || meta.name !== 'openpassword')
    return { version: fallbackVersion, commit: 'unpackaged', tree: null, source_epoch: null }
  return {
    version: typeof meta.version === 'string' ? meta.version : fallbackVersion,
    commit: typeof meta.commit === 'string' && hex.test(meta.commit) ? meta.commit : 'unknown',
    tree: typeof meta.tree === 'string' && hex.test(meta.tree) ? meta.tree : null,
    source_epoch: Number.isSafeInteger(meta.source_epoch) ? (meta.source_epoch as number) : null,
  }
}

export const buildHeader = (b: Build) => `${b.version}+${b.commit.slice(0, 8)}`

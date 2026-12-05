// Which release is answering. An operator or an upgrade check reads it from any response, from outside the host.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import releasePackage from '../package.json' with { type: 'json' }

export const releaseHeader = 'openpassword-release'

/** `<version>+<first 12 of the commit>` from an installed release, or the bare version in a checkout. */
export function releaseIdentity(root = fileURLToPath(new URL('..', import.meta.url))): string {
  const version = releasePackage.version
  try {
    const meta: unknown = JSON.parse(readFileSync(join(root, 'RELEASE.json'), 'utf8'))
    const { version: built, commit } = (meta ?? {}) as { version?: unknown; commit?: unknown }
    // A RELEASE.json for another version, or without a full commit, says nothing about this code.
    if (built === version && typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit))
      return version + '+' + commit.slice(0, 12)
  } catch {
    // No readable RELEASE.json: a checkout.
  }
  return version
}

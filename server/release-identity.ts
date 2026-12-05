// Which release is answering. A person or an upgrade check reads it from any response, from outside the host.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import releasePackage from '../package.json' with { type: 'json' }

export const releaseHeader = 'openpassword-release'

/**
 * `<version>+<first 12 of the commit>` from an installed release, or the bare version where there is no RELEASE.json.
 * Undefined, so that no header is sent, when either value is not of the expected shape or the two files disagree.
 */
export function releaseIdentity(
  root = fileURLToPath(new URL('..', import.meta.url)),
  version: string = releasePackage.version,
): string | undefined {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return
  let text: string
  try {
    text = readFileSync(join(root, 'RELEASE.json'), 'utf8')
  } catch (e) {
    // Only an absent file means a checkout.
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? version : undefined
  }
  try {
    const { version: built, commit } = (JSON.parse(text) ?? {}) as { version?: unknown; commit?: unknown }
    if (built === version && typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit))
      return version + '+' + commit.slice(0, 12)
  } catch {
    // Unreadable as a release record.
  }
}

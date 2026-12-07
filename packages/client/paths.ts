import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

// Where a tool keeps its durable state when no explicit setting names a place. On a host that has a ZEO_ROOT (one root
// for everything a host's tools install and write), that is `$ZEO_ROOT/state/<tool>`. A host that already keeps the
// state in the earlier place goes on using it, so nothing paired or enrolled there is lost; it is not moved.
// Without ZEO_ROOT the earlier place stays the default, as documented for people running the CLI on their own machine.
export function stateDir(
  tool: string,
  earlier: string,
  env: Record<string, string | undefined> = process.env,
): string {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(tool)) throw Error('Invalid tool name')
  const root = env.ZEO_ROOT
  if (!root) return earlier
  if (!isAbsolute(root)) throw Error('ZEO_ROOT must be an absolute path')
  const place = join(root, 'state', tool)
  if (existsSync(place) || !existsSync(earlier)) return place
  return earlier
}

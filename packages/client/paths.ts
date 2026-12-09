import { readdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

// Whether a place already holds state: anything there but an empty directory, or entries named in `others` (which
// belong to another tool sharing the directory). A missing place holds none.
function holdsState(place: string, others: readonly string[] = []): boolean {
  try {
    return readdirSync(place).some((entry) => !others.includes(entry))
  } catch (e) {
    // A file, or a directory this account cannot list, is something there: treat it as state, never as empty.
    return (e as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

// Where a tool keeps its durable state when no explicit setting names a place. Without ZEO_ROOT it is the earlier
// place, as documented for people running OpenPassword on their own machine. On a host with a ZEO_ROOT (one root for
// everything a host's tools install and write) it is `$ZEO_ROOT/state/<tool>`, unless only the earlier place holds
// state: then that state is used where it is, never hidden behind a new or empty directory, and never moved. If both
// hold state, which one is meant cannot be told, so this refuses and names both rather than pick one. `others` names
// entries of the earlier place that another tool keeps there (the CLI's `~/.config/openpassword` also holds the host
// bridge's `hosts/`); they are not this tool's state.
export function stateDir(
  tool: string,
  earlier: string,
  env: Record<string, string | undefined> = process.env,
  others: readonly string[] = [],
): string {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(tool)) throw Error('Invalid tool name')
  const root = env.ZEO_ROOT
  if (!root) return earlier
  if (!isAbsolute(root)) throw Error('ZEO_ROOT must be an absolute path')
  const place = join(root, 'state', tool)
  const inRoot = holdsState(place),
    inEarlier = holdsState(earlier, others)
  if (inRoot && inEarlier)
    throw Error(
      `${tool} state exists in both ${earlier} and ${place}; keep one of them (move or remove the other), ` +
        'or name the place explicitly',
    )
  return inEarlier ? earlier : place
}

/** Whether a parsed JSON value holds a number that is not finite, such as the reading of `1e400`. Iterative, so that a
 * deeply nested body cannot exhaust the stack. */
export function hasNonFinite(value: unknown): boolean {
  const pending: unknown[] = [value]
  while (pending.length) {
    const item = pending.pop()
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) return true
    } else if (item && typeof item === 'object' && !Buffer.isBuffer(item)) {
      for (const inner of Object.values(item)) pending.push(inner)
    }
  }
  return false
}

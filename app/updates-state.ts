// What the Updates tab remembers between reads of the server.
type Shown = { version: string; commit: string | null; sha256: string | null }

// A release as the owner saw it. A version alone does not name it: the same version can be published again.
export const releaseKey = (r: Shown) => [r.version, r.commit, r.sha256].join(' ')

// An accepted upgrade is pending until a read that started after the acceptance has succeeded: the console restarts during an
// upgrade, and a failed or earlier read says nothing about it.
export const stillPending = (acceptedAt: number | null, readStarted: number) =>
  acceptedAt === null || readStarted > acceptedAt ? null : acceptedAt

// Reads answer in any order. An answer to a read started before one already shown is old news, and is dropped: applying it
// could replace a newer "busy" with the idle state from before an upgrade, and stop the page looking again.
export function inOrder() {
  let shown = 0
  return (started: number) => {
    if (started < shown) return false
    shown = started
    return true
  }
}

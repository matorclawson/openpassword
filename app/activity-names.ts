// What an activity row is about, in the workspace's own words, and where to see it.
//
// Only what the workspace payload holds can be named: connections, agent access, computers, members, applications
// and vault items, plus requests, approvals and deposits while they wait. Once a request, approval or deposit is
// decided it leaves the payload, so its rows keep showing the ID, as does any other ID the workspace does not hold.
// Lists are searched in the order below, and the first that holds the ID names it.

type Named = { id: string; label: string }

export type ActivityNames = {
  connections?: Named[]
  grants?: Named[]
  hosts?: Named[]
  members?: Named[]
  apps?: Named[]
  requests?: Named[]
  approvals?: { id: string; op: string }[]
  deposits?: Named[]
  items?: { id: string; title: string }[]
}

// The ID of a waiting request's card on Approvals and in Overview's "Waiting for you" list.
export const requestAnchor = (id: string) => 'request-' + id

export function describeActivityId(
  w: ActivityNames,
  id: string,
): { label: string; href?: string } | undefined {
  if (id === 'owner') return { label: 'Administrator' }
  const named = <T extends { id: string }>(list: T[] | undefined, label: (x: T) => string, href?: string) => {
    const x = list?.find((y) => y.id === id)
    return x && { label: label(x), href }
  }
  return (
    named(w.connections, (c) => c.label, '/vault/' + id) ??
    named(w.grants, (g) => g.label, '/agents') ??
    named(w.hosts, (h) => h.label, '/settings/computers') ??
    named(w.members, (m) => m.label, '/settings/people') ??
    named(w.apps, (a) => a.label, '/settings/applications') ??
    // A waiting request is answered on Approvals, so its row points at that card.
    named(w.requests, (r) => r.label + ' (waiting)', '/approvals#' + requestAnchor(id)) ??
    named(w.approvals, (a) => 'request ' + a.op, '/approvals/' + id) ??
    named(w.deposits, (d) => d.label, '/deposits/' + id) ??
    named(w.items, (i) => i.title, '/vault/' + id)
  )
}

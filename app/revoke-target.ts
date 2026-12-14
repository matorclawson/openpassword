type Named = { id: string; label: string }

export const revokeGone = 'This is no longer here, so there is nothing to revoke.'

// What Revoke acts on, found by the item chosen. Nothing, when it has left the lists since the dialog opened.
export function revokeTarget(
  lists: { connections: Named[]; grants: Named[]; members: Named[] },
  id: string,
) {
  const c = lists.connections.find((x) => x.id === id),
    g = lists.grants.find((x) => x.id === id),
    m = lists.members.find((x) => x.id === id)
  if (c)
    return {
      path: 'connections',
      label: c.label,
      effect: 'Agents using it are refused from now on, and its agent access stops working.',
    }
  if (g)
    return {
      path: 'grants',
      label: g.label,
      effect: 'Its next call is refused; a call already under way may finish.',
    }
  if (m)
    return {
      path: 'members',
      label: m.label,
      effect: 'They are signed out of this workspace and cannot open it again.',
    }
}

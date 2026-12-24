// An agent's access as every screen that lists it says it.
import type { Connection, Grant, Workspace } from './types'
import { stamp } from './words'

export const grantState = (w: Workspace, g: Grant) =>
  !g.active
    ? 'Revoked'
    : g.expires <= Date.now()
      ? 'Expired'
      : g.host_revoked
        ? 'Computer removed'
        : w.managed_hosts && !g.host
          ? 'Needs a connected computer'
          : 'Active'

// The colour of a state's pill; the word is always shown too.
export const grantTone = (w: Workspace, g: Grant) => {
  const state = grantState(w, g)
  return state === 'Active' ? 'ok' : state === 'Revoked' || state === 'Expired' ? 'bad' : 'warn'
}

export function AgentLinks({ w, c }: { w: Workspace; c: Connection }) {
  const grants = w.grants.filter((g) => g.connection_id === c.id)
  return (
    <div className="agentLinks">
      <strong>Agent access visible to you</strong>
      {grants.length ? (
        <ul>
          {grants.map((g) => (
            <li key={g.id}>
              <a href={'/agents#' + g.id}>{g.label}</a>
              <small>
                {grantState(w, g)} · expires {stamp(g.expires)}
              </small>
            </li>
          ))}
        </ul>
      ) : (
        <small>No visible agent access.</small>
      )}
    </div>
  )
}

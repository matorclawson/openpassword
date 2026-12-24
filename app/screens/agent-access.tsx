// Agent access: which agent may use which service account, and until when.
import { KeyRound } from 'lucide-react'
import { describeAction } from '../action-words'
import { grantState, grantTone } from '../console/grants'
import { actionButton as btn, RevokeButton } from '../console/parts'
import type { Connection, Workspace } from '../console/types'
import { stamp } from '../console/words'

// Why Give access is off, and what a workspace that takes no pairing codes says on /device.
export function AgentAccessNotices({
  w,
  active,
  expired,
  pathname,
  show,
}: {
  w: Workspace
  active: Connection[]
  expired: Connection[]
  pathname: string
  show: (modal: string, id?: string) => void
}) {
  return (
    <>
      {!active.length &&
        (expired.length ? (
          // A service that only ran out is not missing: say so and offer the fix in place.
          <div role="status">
            {expired.map((c) => (
              <p key={c.id}>
                Give access is off because {c.label} expired on{' '}
                {stamp(c.access_expires_at!)}.{' '}
                {c.manage
                  ? btn('Extend ' + c.label, () => show('sharing', c.id))
                  : 'Ask whoever manages it to extend it.'}
              </p>
            ))}
          </div>
        ) : (
          <p role="status">
            Give access is off until there is a service to share:{' '}
            <a href="/connections">add a service account</a>.
          </p>
        ))}
      {pathname === '/device' && w.managed_hosts && (
        <p role="status">
          This workspace takes no pairing codes: agents ask through a connected computer.
          Connect the agent’s computer under <a href="/settings">Workspace → Computers</a>,
          then run <code>openpassword pair</code> there; its request shows on{' '}
          <a href="/activity">Activity</a>.
        </p>
      )}
    </>
  )
}

export function AgentAccessList({
  w,
  active,
  includes,
  show,
}: {
  w: Workspace
  active: Connection[]
  includes: (...values: string[]) => boolean
  show: (modal: string, id?: string) => void
}) {
  return (w.grants.length ? (
    w.grants
      .filter((g) => {
        const connection = w.connections.find((c) => c.id === g.connection_id)
        return includes(
          g.label,
          g.id,
          g.model || '',
          g.ops,
          connection?.label || '',
          connection?.vault_item?.title || '',
        )
      })
      .map((g) => (
        <article key={g.id} id={g.id} tabIndex={-1}>
          <KeyRound />
          <div className="grow">
            <strong>{g.label}</strong>
            <small>
              {g.host || 'Not tied to a computer'} ·{' '}
              <span className={'pill ' + grantTone(w, g)}>{grantState(w, g)}</span> ·
              Expires {stamp(g.expires)}
            </small>
            {(() => {
              const c = w.connections.find((c) => c.id === g.connection_id)
              return c ? (
                <div className="grantPath">
                  <span>
                    Provider connection{' '}
                    <a href={'/connections#' + c.id}>{c.label}</a>
                  </span>
                  <span>
                    Credential source{' '}
                    {c.vault_item ? (
                      <a href={'/vault/' + c.vault_item.id}>{c.vault_item.title}</a>
                    ) : c.private_source ? (
                      <a href="/vault/private">
                        Copy delegated from your private vault
                      </a>
                    ) : (
                      'Stored on connection'
                    )}
                  </span>
                </div>
              ) : (
                <small>Connection unavailable</small>
              )
            })()}
            <small>
              Can: {JSON.parse(g.ops).map(describeAction).join(', ')}
              {g.model && ' · Model ' + g.model}
              {!!g.add_missing_limit &&
                ' · A request with no length limit gets the agent access limit'}
            </small>
            {g.connected_at && (
              <small>Client connected {stamp(g.connected_at)}</small>
            )}
            <details>
              <summary>Details</summary>
              <small>
                Actions · {JSON.parse(g.ops).join(', ')}
                <br />
                Access ID · <code>{g.id}</code>
              </small>
            </details>
          </div>
          {g.active && g.expires > Date.now() ? <RevokeButton id={g.id} label={g.label} show={show} /> : null}
        </article>
      ))
  ) : (
    <div className="empty">
      <KeyRound />
      <h3>No agent has access yet</h3>
      <p>
        {active.length
          ? 'Choose Give access to connect your first agent.'
          : 'Add a service account first.'}
      </p>
    </div>
  ))
}

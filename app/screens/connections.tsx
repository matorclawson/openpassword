// Connections: the provider accounts people and agents can use.
import { KeyRound, Layers, ShieldCheck, Vault } from 'lucide-react'
import { AgentLinks, grantState } from '../console/grants'
import { actionButton as btn, RevokeButton } from '../console/parts'
import type { Connection, Workspace } from '../console/types'
import { stamp } from '../console/words'

export function ConnectionMetrics({ w, active }: { w: Workspace; active: Connection[] }) {
  return (
    <div className="metrics">
      {[
        [Vault, 'Active connections', active.length],
        [
          KeyRound,
          'Active agent access',
          w.grants.filter((x) => grantState(w, x) === 'Active').length,
        ],
        [ShieldCheck, 'Awaiting approval', w.approvals.length],
      ].map(([I, label, n]) => {
        const Icon = I as typeof Vault
        return (
          <div key={String(label)}>
            <Icon size={19} />
            <span>{String(label)}</span>
            <strong>{String(n)}</strong>
          </div>
        )
      })}
    </div>
  )
}

export function ConnectionList({
  w,
  list,
  active,
  q,
  show,
  startGrant,
  browse,
}: {
  w: Workspace
  list: Connection[]
  active: Connection[]
  q: string
  show: (modal: string, id?: string) => void
  startGrant: (c: Connection) => void
  browse: () => void
}) {
  return (list.length ? (
    list.map((c) => (
      <article key={c.id} id={c.id} tabIndex={-1}>
        <div className="mark">
          <Layers />
        </div>
        <div className="grow">
          <strong>{c.label}</strong>
          <small>
            {w.providers[c.provider].name} · {c.source}
            {c.access_expires_at && ' · Access ends ' + stamp(c.access_expires_at)}
            {c.identity && ' · ' + c.identity}
            {c.manage &&
              ' · ' +
                {
                  private: 'Only you',
                  specific: 'Specific people',
                  organization: 'Whole organization',
                }[c.visibility]}
          </small>
          <details
            className="connectionAccess"
            open={
              (typeof window !== 'undefined' && location.hash === '#' + c.id) ||
              undefined
            }
          >
            <summary>Credential and agent access</summary>
            <small>Credential source</small>
            {c.vault_item ? (
              <a href={'/vault/' + c.vault_item.id}>{c.vault_item.title}</a>
            ) : c.private_source ? (
              <a href="/vault/private">Copy delegated from your private vault</a>
            ) : (
              <span>Stored on this provider connection</span>
            )}
            <AgentLinks w={w} c={c} />
            {active.some((x) => x.id === c.id) && (
              <button onClick={() => startGrant(c)}>Give an agent access</button>
            )}
          </details>
        </div>
        <span
          className={
            'pill ' +
            (!c.active || (c.access_expires_at && c.access_expires_at <= Date.now())
              ? 'bad'
              : 'ok')
          }
        >
          {!c.active
            ? 'Revoked'
            : c.access_expires_at && c.access_expires_at <= Date.now()
              ? 'Expired'
              : 'Active'}
        </span>
        {!!c.active && c.manage && (
          <div className="actions">
            {btn('Edit label', () => show('label', c.id))}
            {btn('Edit access', () => show('sharing', c.id))}
            {c.provider === 'google_workspace'
              ? btn('Reconnect', () => show('reconnect', c.id))
              : btn('Rotate', () => show('rotate', c.id))}
            <RevokeButton id={c.id} label={c.label} show={show} />
          </div>
        )}
      </article>
    ))
  ) : (
    <div className="empty">
      <Vault />
      <h3>{q ? 'No matching connections' : 'Your vault is ready'}</h3>
      <p>
        {q
          ? 'Try a provider or account name.'
          : 'Add a provider account, then give an agent access to the operations it needs.'}
      </p>
      {!q && btn('Browse integrations', browse)}
    </div>
  ))
}

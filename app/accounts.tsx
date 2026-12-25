'use client'
// Provider accounts as vault items: a row in the vault list and a page that says who can use it.
import { ArrowLeft, ChevronRight, Layers, Plus } from 'lucide-react'
import { AgentLinks } from './console/grants'
import { actionButton, RevokeButton } from './console/parts'
import type { Connection, Workspace } from './console/types'
import { stamp } from './console/words'

export const isAccount = (id: string) => id.startsWith('con_')

const state = (c: Connection) =>
  !c.active ? 'Revoked' : c.access_expires_at && c.access_expires_at <= Date.now() ? 'Expired' : 'Active'

const open = (e: React.MouseEvent<HTMLAnchorElement>) => {
  if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
  e.preventDefault()
  history.pushState(null, '', e.currentTarget.href)
}

export function AccountRow({ w, c, current }: { w: Workspace; c: Connection; current: boolean }) {
  return (
    <div className="vaultRowWrap">
      <a
        id={'row-' + c.id}
        className="vaultRow"
        aria-current={current ? 'page' : undefined}
        href={'/vault/' + c.id}
        onClick={open}
      >
        <span className="serviceMark" aria-hidden="true">
          <Layers size={19} />
        </span>
        <span className="rowText">
          <strong>{c.label}</strong>
          <small>
            {w.providers[c.provider].name}
            {state(c) !== 'Active' && ' · ' + state(c)}
          </small>
        </span>
        <ChevronRight size={17} />
      </a>
    </div>
  )
}

export function AccountDetail({
  w,
  c,
  show,
  give,
}: {
  w: Workspace
  c: Connection
  show: (modal: string, id?: string) => void
  give: (c: Connection) => void
}) {
  return (
    <div className="vaultContent reader service">
      <a className="backlink" href="/vault" onClick={open}>
        <ArrowLeft size={16} /> Back to vault
      </a>
      <div className="serviceHead">
        <span className="serviceMark" aria-hidden="true">
          <Layers size={22} />
        </span>
        <div>
          <h1>{c.label}</h1>
          <small>
            {w.providers[c.provider].name} · {state(c)}
          </small>
        </div>
      </div>
      <section>
        <div className="accessHead">
          <h2>Who can use it</h2>
          {state(c) === 'Active' && w.role !== 'viewer' && (
            <button type="button" className="primary" onClick={() => give(c)}>
              <Plus size={16} /> Allow agent
            </button>
          )}
        </div>
        <div className="serviceCard">
          <AgentLinks w={w} c={c} />
        </div>
      </section>
      <section>
        <h2>About</h2>
        <div className="serviceCard">
          <dl className="facts">
            {c.identity && (
              <>
                <dt>Account</dt>
                <dd>{c.identity}</dd>
              </>
            )}
            <dt>Owner</dt>
            <dd>{c.source}</dd>
            {c.manage && (
              <>
                <dt>People</dt>
                <dd>
                  {{ private: 'Only you', specific: 'Specific people', organization: 'Whole organization' }[
                    c.visibility
                  ] ?? c.visibility}
                </dd>
              </>
            )}
            {c.access_expires_at && (
              <>
                <dt>Access ends</dt>
                <dd>{stamp(c.access_expires_at)}</dd>
              </>
            )}
            <dt>Credential</dt>
            <dd>
              {c.vault_item ? (
                <a href={'/vault/' + c.vault_item.id}>{c.vault_item.title}</a>
              ) : c.private_source ? (
                <a href="/vault/private">Copy delegated from your private vault</a>
              ) : (
                'Stored with this account'
              )}
            </dd>
          </dl>
          {!!c.active && c.manage && (
            <div className="actions">
              {actionButton('Edit label', () => show('label', c.id))}
              {actionButton('Edit access', () => show('sharing', c.id))}
              {c.provider === 'google_workspace'
                ? actionButton('Reconnect', () => show('reconnect', c.id))
                : actionButton('Rotate', () => show('rotate', c.id))}
              <RevokeButton id={c.id} label={c.label} show={show} />
            </div>
          )}
        </div>
      </section>
    </div>
  )
}

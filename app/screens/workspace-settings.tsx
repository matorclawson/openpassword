// Settings: sign-in providers and model spending, people, computers, the signed-in person's sign-in and safety, and
// identity applications.
import { useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { ApplicationDetails } from '../application-details'
import { ConnectApplication, presets } from '../connect-application'
import { Authentication, Profile } from '../authentication'
import { HostDirectory } from '../host-directory'
import { FeedToken } from '../feed-token'
import { dollars } from '../money'
import { readApplications, request } from '../console/api'
import { actionButton as btn, RevokeButton } from '../console/parts'
import type { Workspace } from '../console/types'

export function WorkspaceSettings({
  w,
  revision,
  load,
  show,
  work,
  includes,
  section = 'general',
}: {
  w: Workspace
  revision: number
  load: () => Promise<Workspace>
  show: (modal: string, id?: string) => void
  work: (f: () => Promise<void>) => Promise<void>
  includes: (...values: string[]) => boolean
  section?: 'general' | 'people' | 'computers' | 'security' | 'applications'
}) {
  const [applicationDetail, setApplicationDetail] = useState<{ tenant: string; id: string } | null>(null)
  // The app being connected: a preset's name, '' for any other, nothing when no dialog is open.
  const [connecting, setConnecting] = useState<string>()
  return (
    <>
      {section === 'general' && (
        <>
          {w.role === 'owner' && <Authentication request={request} />}
          {w.role !== 'owner' && w.billing.length === 0 && (
            <p>
              Your passkeys, username and password are under <a href="/settings/security">Security</a>.
            </p>
          )}
          {w.billing.length > 0 && (
            <section className="authentication">
              <h2>Model spending</h2>
              {w.billing.map((b, i) => (
                <article key={i}>
                  <div className="grow">
                    <strong>{b.label}</strong>
                    <small>
                      {dollars(b.spent)} spent · {dollars(b.held)} reserved ·{' '}
                      {dollars(b.available)} left
                    </small>
                  </div>
                </article>
              ))}
            </section>
          )}
        </>
      )}
      {section === 'people' &&
        (w.role === 'owner' ? (
          <section className="authentication">
            <h2 className="srOnly">People</h2>
            <p>
              Viewers can see what exists and the history. Editors can open shared
              passwords and give agents access.
            </p>
            {btn('Add member', () => show('member'))}
            {w.members
              .filter((m) => includes(m.label, m.role))
              .map((m) => (
                <article key={m.id}>
                  <div className="grow">
                    <strong>{m.label}</strong>
                    <small>{m.role}</small>
                  </div>
                  {m.active ? <RevokeButton id={m.id} label={m.label} show={show} /> : 'Revoked'}
                </article>
              ))}
          </section>
        ) : (
          <p>Only the owner manages members.</p>
        ))}
      {section === 'computers' &&
        (w.role === 'owner' ? (
          <HostDirectory
            key={w.tenant}
            hosts={w.hosts}
            managed={w.managed_hosts}
            version={w.version}
            packaged={w.packaged}
            request={request}
            reload={load}
          />
        ) : (
          <p>Only the owner manages computers.</p>
        ))}
      {section === 'security' && <Profile request={request} />}
      {section === 'security' && (
        <section className="authentication">
          <h2>Pause switches</h2>
          <article>
            <ShieldCheck />
            <div className="grow">
              <strong>All agent activity</strong>
              <small>{w.paused ? 'Paused' : 'Running'} in this workspace</small>
            </div>
            {w.role === 'owner' &&
              btn(w.paused ? 'Resume all agents' : 'Pause all agents', () =>
                work(async () => {
                  await request('admin/dispatch', { paused: !w.paused })
                  await load()
                }),
              )}
          </article>
          {w.role === 'owner' && (
            <details>
              <summary>Pause one service</summary>
              {Object.entries(w.providers).map(([p, v]) => (
                <div key={p}>
                  <article>
                    <div className="grow">
                      <strong>{v.name}</strong>
                      <small>
                        {w.provider_stops.includes(p) ? 'Paused' : 'Running'}
                      </small>
                    </div>
                    {btn(w.provider_stops.includes(p) ? 'Resume' : 'Pause', () =>
                      work(async () => {
                        await request('admin/dispatch/' + p, {
                          paused: !w.provider_stops.includes(p),
                        })
                        await load()
                      }),
                    )}
                  </article>
                  <details>
                    <summary>{v.name}: pause one action</summary>
                    {v.actions.map((a) => (
                      <article key={a.id}>
                        <strong className="grow">{a.id}</strong>
                        {btn(
                          w.operation_stops.includes(a.id) ? 'Resume' : 'Pause',
                          () =>
                            work(async () => {
                              await request('admin/dispatch/' + p + '/' + a.id, {
                                paused: !w.operation_stops.includes(a.id),
                              })
                              await load()
                            }),
                        )}
                      </article>
                    ))}
                  </details>
                </div>
              ))}
            </details>
          )}
        </section>
      )}
      {section === 'security' && w.role === 'owner' && <FeedToken key={w.tenant} created={w.activity_feed ?? null} reload={load} />}
      {section === 'applications' &&
        (w.role === 'owner' ? (
        <section className="authentication">
          <h2 className="srOnly">Identity applications</h2>
          <div className="appPresets">
            {presets.map((name) => (
              <button type="button" key={name} onClick={() => setConnecting(name)}>
                Connect {name}
              </button>
            ))}
          </div>
          <div className="appOther">
            <button type="button" className="primary" onClick={() => setConnecting('')}>
              Connect another app
            </button>
            {btn('Custom OIDC (manual)', () => show('app'))}
          </div>
          {connecting !== undefined && (
            <ConnectApplication
              key={w.tenant + ':' + connecting}
              name={connecting || undefined}
              close={() => setConnecting(undefined)}
              connected={load}
            />
          )}
          {w.apps
            .filter((a) => includes(a.label, a.audience))
            .map((a) => {
              const expanded =
                applicationDetail?.tenant === w.tenant &&
                applicationDetail.id === a.id
              const detailId = 'details-' + a.id

              return (
                <div key={a.id}>
                  <article className="appRow">
                    <div className="grow">
                      <strong>{a.label}</strong>
                      <small>{a.audience}</small>
                    </div>
                    <button
                      type="button"
                      aria-controls={detailId}
                      aria-expanded={expanded}
                      onClick={() =>
                        setApplicationDetail(
                          expanded ? null : { tenant: w.tenant, id: a.id },
                        )
                      }
                    >
                      {expanded ? 'Hide details' : 'View details'}
                    </button>
                    {btn(a.active ? 'Suspend' : 'Activate', () =>
                      work(async () => {
                        await request('admin/apps/' + a.id, { active: !a.active })
                        await load()
                      }),
                    )}
                  </article>
                  <div id={detailId} hidden={!expanded}>
                    {expanded && (
                      <ApplicationDetails
                        key={w.tenant + ':' + a.id + ':' + revision}
                        id={a.id}
                        read={readApplications}
                      />
                    )}
                  </div>
                </div>
              )
            })}
        </section>
        ) : (
          <p>Only the owner manages applications.</p>
        ))}
    </>
  )
}

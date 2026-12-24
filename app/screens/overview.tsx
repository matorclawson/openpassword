'use client'
// The first screen: what waits, the last few things that happened, and where things stand.
import { useEffect, useState } from 'react'
import { folded, words } from '../activity-feed'
import { request } from '../console/api'
import { useConsole } from '../console/context'
import { grantState } from '../console/grants'
import { Waiting, waitingCount } from './waiting'

type Event = {
  id: number
  action: string
  actor: string
  subject: string
  at: number
  subject_title?: string | null
}

export function Overview() {
  const { w, revision, describe, depositCard, approvalCard, give, go, error, modal } = useConsole()
  const [events, setEvents] = useState<Event[] | null>(),
    [items, setItems] = useState<number>()
  useEffect(() => {
    let current = true
    request('admin/activity').then(
      (page) => current && setEvents(folded(page.events as Event[]).slice(-5).reverse()),
      () => current && setEvents(null),
    )
    request('admin/items?q=&page=1').then(
      (list) => current && setItems(list.total),
      () => {},
    )
    return () => {
      current = false
    }
  }, [w.tenant, revision])
  const agents = w.grants.filter((g) => grantState(w, g) === 'Active').length
  const count = (n: number, one: string) => n + ' ' + one + (n === 1 ? '' : 's')
  return (
    <>
      <div className="heading">
        <div>
          <h1>Overview</h1>
        </div>
      </div>
      {error && !modal && error}
      <section className="panel">
        {waitingCount(w) ? (
          <Waiting {...{ w, depositCard, approvalCard, give }} review={() => go('Approvals')} />
        ) : (
          <p className="overviewQuiet">Nothing is waiting for you.</p>
        )}
      </section>
      <section className="panel">
        <div className="toolbar">
          <h2>Latest</h2>
          <a href="/activity">All activity</a>
        </div>
        {events?.map((e) => (
          <article className="feedRow" key={e.id}>
            <div className="grow">
              <strong>{words(e.action)}</strong>
              <small>
                {describe(e.actor)?.label ?? e.actor}
                {/* A call's own id says nothing to a person. */}
                {!e.subject.startsWith('exec_') &&
                  ' · ' + (describe(e.subject)?.label ?? e.subject_title ?? e.subject)}
              </small>
            </div>
            <time dateTime={new Date(e.at).toISOString()}>
              {new Date(e.at).toISOString().slice(0, 16).replace('T', ' ')} UTC
            </time>
          </article>
        ))}
        {events === null && <p className="overviewQuiet" role="status">Activity is temporarily unavailable.</p>}
        {events && !events.length && <p className="overviewQuiet">Nothing has happened yet.</p>}
      </section>
      <ul className="overviewStatus">
        <li>
          <a href="/vault">
            {items === undefined ? 'Vault' : count(items, 'stored item')},{' '}
            {count(w.connections.filter((c) => c.active).length, 'provider account')}
          </a>
        </li>
        <li>
          <a href="/agents">{count(agents, 'active agent access').replace('accesss', 'accesses')}</a>
        </li>
        <li>
          <a href={w.role === 'owner' ? '/settings/updates' : '/settings'}>
            OpenPassword v{w.version}
          </a>
        </li>
      </ul>
    </>
  )
}

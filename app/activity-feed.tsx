'use client'
import { Fragment, useEffect, useState } from 'react'
import { describeAction } from './action-words'

type Event = {
  id: number
  action: string
  actor: string
  subject: string
  at: number
  subject_title?: string | null
}

// Follows the workspace's activity by long-polling until `signal` aborts. `onEvents` gets each page of new events,
// newest first, and `first` says whether it is the initial page; `onStatus` gets the connection state in words.
// A signed-out or switched session reloads the page.
export function watchActivity(
  signal: AbortSignal,
  onEvents: (events: Event[], first: boolean) => void,
  onStatus: (status: string) => void = () => {},
) {
  let retry: ReturnType<typeof setTimeout>
  signal.addEventListener('abort', () => clearTimeout(retry))
  void (async () => {
    let cursor: number | undefined
    let delay = 500
    while (!signal.aborted) {
      try {
        const response = await fetch(
          '/api/admin/activity' + (cursor === undefined ? '' : '?after=' + cursor),
          { cache: 'no-store', signal },
        )
        if (response.status === 401 || response.status === 409) {
          location.reload()
          return
        }
        if (!response.ok) {
          const updating = response.status === 503 && response.headers.has('retry-after')
          throw Error(updating ? 'Server updating · reconnecting…' : 'Reconnecting…')
        }
        const page = await response.json()
        if (signal.aborted) return
        const first = cursor === undefined
        cursor = page.cursor
        onEvents((page.events as Event[]).reverse(), first)
        onStatus('Live')
        delay = 500
      } catch (error) {
        if (signal.aborted) return
        onStatus(
          error instanceof Error && error.message.startsWith('Server updating')
            ? error.message
            : 'Reconnecting…',
        )
        await new Promise<void>((resolve) => {
          retry = setTimeout(resolve, delay + Math.random() * 250)
        })
        delay = Math.min(delay * 2, 10000)
      }
    }
  })()
}

// What happened, as a person says it. An operation is named by what it does; "confirmed" is what usually happens and
// goes unsaid.
export function words(action: string) {
  const [op, ...rest] = action.split(' · ')
  if (!/^[a-z0-9_]+(\.[a-z0-9_]+)+$/.test(op)) return action
  return [describeAction(op), ...rest.filter((r) => r !== 'confirmed')].join(' · ')
}
const day = (at: number) =>
  new Date(at).toLocaleDateString(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  })

// A model request is recorded when it is claimed and again with its outcome: one row says both. A claim that added
// something, such as a length limit, stays.
export function folded<T extends { action: string; subject: string }>(events: T[]) {
  const answered = new Set(
    events.filter((e) => e.action !== 'Model request claimed').map((e) => e.subject),
  )
  return events.filter((e) => e.action !== 'Model request claimed' || !answered.has(e.subject))
}

type Describe = (id: string) => { label: string; href?: string } | undefined

// onNew runs when events arrive after the first page, so the rest of the page can refresh what it shows. describe
// names an ID the workspace holds and says where it is shown (app/activity-names.ts); other IDs are shown as they are.
export function ActivityFeed({
  query,
  onNew,
  describe = () => undefined,
}: {
  query: string
  onNew?: () => void
  describe?: Describe
}) {
  const [events, setEvents] = useState<Event[]>([])
  const [status, setStatus] = useState('Connecting…')
  useEffect(() => {
    const controller = new AbortController()
    watchActivity(
      controller.signal,
      (rows, first) => {
        if (!first && rows.length) onNew?.()
        if (rows.length) setEvents((previous) => [...rows, ...previous].slice(0, 100))
      },
      setStatus,
    )
    return () => controller.abort()
  }, [])
  const [filters, setFilters] = useState<{ agent?: string; item?: string; action?: string }>({})
  const [page, setPage] = useState(1)
  // An item named by its title, whether or not the workspace payload lists it; one since deleted says so.
  const subjectName = (e: Event) =>
    describe(e.subject)?.label ??
    e.subject_title ??
    (e.subject.startsWith('item_') ? 'a deleted item' : e.subject)
  const name = (id: string) => describe(id)?.label ?? id
  const isItem = (e: Event) => e.subject.startsWith('item_')
  const rows = folded(events)
  const visible = rows
    .filter((e) =>
      [e.action, words(e.action), e.actor, e.subject, name(e.actor), subjectName(e)]
        .join(' ')
        .toLowerCase()
        .includes(query.toLowerCase()),
    )
    .filter(
      (e) =>
        (!filters.agent || name(e.actor) === filters.agent) &&
        (!filters.item || (isItem(e) && subjectName(e) === filters.item)) &&
        (!filters.action || e.action === filters.action),
    )
  const pageSize = 25
  const pages = Math.max(1, Math.ceil(visible.length / pageSize))
  const shown = visible.slice(
    (Math.min(page, pages) - 1) * pageSize,
    Math.min(page, pages) * pageSize,
  )
  // The few most frequent values of a column of the loaded events, as chips.
  const top = (values: string[]) =>
    [...values.reduce((m, v) => m.set(v, (m.get(v) ?? 0) + 1), new Map<string, number>())]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([v]) => v)
  const chips: [keyof typeof filters, string, string[]][] = [
    ['agent', 'Agent', top(rows.map((e) => name(e.actor)))],
    ['item', 'Item', top(rows.filter(isItem).map(subjectName))],
    ['action', 'Action', top(rows.map((e) => e.action))],
  ]
  const link = (e: Event) => {
    const d = describe(e.subject)
    if (d) return d.href ? <a href={d.href}>{d.label}</a> : <>{d.label}</>
    if (isItem(e))
      return e.subject_title ? (
        <a href={'/vault/' + e.subject}>{e.subject_title}</a>
      ) : (
        <>a deleted item</>
      )
    return <code>{e.subject}</code>
  }
  const actorLink = (id: string) => {
    const d = describe(id)
    if (!d) return <code>{id}</code>
    return d.href ? <a href={d.href}>{d.label}</a> : <>{d.label}</>
  }
  return (
    <>
      <small className="feedStatus" role="status">
        {status}
      </small>
      <details className="feedFilters">
        <summary>Filter</summary>
        {chips.map(([key, label, values]) =>
          values.length > 1 || filters[key] ? (
            <div key={key} role="group" aria-label={label + ' filter'} className="chipRow">
              <span>{label}</span>
              {values.map((v) => (
                <button
                  key={v}
                  type="button"
                  className={filters[key] === v ? 'chip on' : 'chip'}
                  aria-pressed={filters[key] === v}
                  onClick={() => {
                    setFilters({ ...filters, [key]: filters[key] === v ? undefined : v })
                    setPage(1)
                  }}
                >
                  {key === 'action' ? words(v) : v}
                </button>
              ))}
            </div>
          ) : null,
        )}
      </details>
      {/* What is filtered on stays in sight with the list closed, and each can be taken off. */}
      {Object.values(filters).some(Boolean) && (
        <div className="chipRow activeFilters">
          {chips.map(([key]) =>
            filters[key] ? (
              <button
                key={key}
                type="button"
                className="chip on"
                aria-label={'Remove filter ' + filters[key]}
                onClick={() => {
                  setFilters({ ...filters, [key]: undefined })
                  setPage(1)
                }}
              >
                {key === 'action' ? words(filters[key]!) : filters[key]} ×
              </button>
            ) : null,
          )}
        </div>
      )}
      {shown.map((e, i) => (
        <Fragment key={e.id}>
          {(!i || day(shown[i - 1].at) !== day(e.at)) && <h3 className="feedDay">{day(e.at)}</h3>}
          <article className="feedRow">
            <div className="grow">
              <strong>{words(e.action)}</strong>
              <small>
                {actorLink(e.actor)}
                {/* A call's own id says nothing to a person. */}
                {!e.subject.startsWith('exec_') && <> · {link(e)}</>}
              </small>
            </div>
            <time dateTime={new Date(e.at).toISOString()} title={new Date(e.at).toISOString()}>
              {new Date(e.at).toISOString().slice(11, 16)} UTC
            </time>
          </article>
        </Fragment>
      ))}
      {!visible.length && (
        <p>
          {query || Object.values(filters).some(Boolean)
            ? 'No matching events.'
            : 'Waiting for activity.'}
        </p>
      )}
      {pages > 1 && (
        <div className="pager">
          <button aria-label="Previous page" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            ‹
          </button>
          <span>
            Page {Math.min(page, pages)} of {pages}
          </span>
          <button aria-label="Next page" disabled={page >= pages} onClick={() => setPage(page + 1)}>
            ›
          </button>
        </div>
      )}
    </>
  )
}

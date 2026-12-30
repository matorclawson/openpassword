'use client'
// Keys that agents ask for by name: what waits for the owner, what is out now, and the standing rules. The list reads
// itself again every few seconds while the page is visible, so a request appears without a reload.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReleaseRuleView, SecretAccessView, SecretRuleView } from '../server/secret-access'

type Request = (path: string, body?: unknown, method?: string) => Promise<any>
type Listing = {
  requests: SecretAccessView[]
  rules: SecretRuleView[]
  items: { id: string; title: string; username: string; category: string; release_rules: ReleaseRuleView | null }[]
}

const when = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }) + ' UTC'
const refreshMs = 3000

export function KeyAccess({
  busy,
  request,
  work,
  reload,
}: {
  busy: boolean
  request: Request
  work: (f: () => Promise<void>) => Promise<void>
  reload: () => Promise<unknown>
}) {
  const [listing, setListing] = useState<Listing>()
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')
  // The badge and the rest of the queue come from the workspace: it is read again when what waits here changes.
  const shown = useRef<string>(undefined),
    again = useRef(reload)
  again.current = reload
  const read = useCallback(
    () =>
      request('admin/secret-access').then(
        (l: Listing) => {
          const now = l.requests
            .filter((r) => r.state === 'waiting')
            .map((r) => r.id)
            .join()
          if (shown.current !== undefined && shown.current !== now) again.current()
          shown.current = now
          setListing(l)
          setProblem('')
        },
        (e: Error) => setProblem(e.message),
      ),
    [request],
  )
  useEffect(() => {
    read()
    const timer = setInterval(() => {
      if (!document.hidden) read()
    }, refreshMs)
    return () => clearInterval(timer)
  }, [read])
  const act = (path: string, body: unknown, method?: string, done?: (answer: any) => string) =>
    work(async () => {
      const answer = await request(path, body, method)
      setNotice(done?.(answer) ?? '')
      await read()
      await reload()
    })
  if (problem && !listing) return <p role="alert">{problem}</p>
  if (!listing) return <p role="status">Reading key requests…</p>
  const signing = listing.items.filter((i) => i.release_rules)
  const waiting = listing.requests.filter((r) => r.state === 'waiting'),
    live = listing.requests.filter((r) => r.state === 'approved')
  return (
    <section className="keyAccess" aria-label="Keys for agents">
      {problem && <p role="alert">{problem}</p>}
      {notice && <p role="status">{notice}</p>}
      {waiting.map((r) => (
        <article key={r.id}>
          <form
            className="grow"
            onSubmit={(e) => {
              e.preventDefault()
              const f = new FormData(e.currentTarget)
              act('admin/secret-access/' + r.id + '/approve', {
                item_id: String(f.get('item')),
                hours: Number(f.get('hours')),
                shown_purpose: r.purpose,
                shown_login: r.login,
                always: f.get('always') === 'on',
              })
            }}
          >
            <strong>
              {r.agent} asks for {r.login ? 'the login ' : ''}“{r.name}”
            </strong>
            <small>
              On computer “{r.host.label || r.host.id}” · agent key fingerprint{' '}
              <code>{r.key_fingerprint}</code> · its purpose: {r.purpose}
            </small>
            <label>
              {r.login ? 'Login item' : 'Vault item'}
              <select
                name="item"
                required
                defaultValue={listing.items.find((i) => i.title === r.name && (!r.login || (i.username && !i.release_rules)))?.id ?? ''}
              >
                <option value="" disabled>
                  {r.login ? 'Choose the login to send' : 'Choose the key to send'}
                </option>
                {listing.items.map((i) => (
                  <option key={i.id} value={i.id} disabled={r.login && (!i.username || !!i.release_rules)}>
                    {i.title}
                    {i.username ? ' · ' + i.username : ''}
                    {i.release_rules ? ' · release signing key: one use, within 10 minutes' : ''}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Hours
              <input name="hours" type="number" min={1} max={720} defaultValue={r.hours} required />
            </label>
            <label className="check">
              <input name="always" type="checkbox" /> Always allow this agent to get “{r.name}”
              without asking me
            </label>
            <small>
              {r.login
                ? 'The computer receives the item’s username and its password. Revoking cannot take back what it has read.'
                : 'The computer receives the key itself. Revoking cannot take back a key it has read.'}
            </small>
            <div className="actions">
              <button disabled={busy} type="submit">
                Approve
              </button>
              <button
                disabled={busy}
                type="button"
                onClick={() => act('admin/secret-access/' + r.id + '/deny', {})}
              >
                Deny
              </button>
            </div>
          </form>
        </article>
      ))}
      {live.length > 0 && <h2>Keys out now</h2>}
      {live.map((r) => (
        <article key={r.id}>
          <div className="grow">
            <strong>
              {r.item?.title} → {r.agent}
            </strong>
            <small>
              “{r.name}” on “{r.host.label || r.host.id}”{r.login ? ' · username and password' : ''} · ends{' '}
              {r.expires_at && when(r.expires_at)} ·{' '}
              {r.delivered_at ? 'last sent ' + when(r.delivered_at) : 'not sent yet'}
              {r.released ? ' · file deleted (' + r.released + ')' : ''}
            </small>
          </div>
          <button
            disabled={busy}
            onClick={() =>
              act('admin/secret-access/' + r.id + '/revoke', {}, undefined, (a) =>
                a.delivered
                  ? 'Revoked. ' +
                    (r.item?.title ?? 'The key') +
                    ' was already sent: change it at its service if it must stop working.'
                  : 'Revoked before it was sent.',
              )
            }
          >
            Revoke
          </button>
        </article>
      ))}
      {(listing.rules.length > 0 || signing.length > 0) && (
        <details>
          <summary>
            Standing rules ({listing.rules.length + signing.length}){' '}
            <small>Give new ones from the item.</small>
          </summary>
          {listing.rules.length > 0 && <h2>Allowed without asking</h2>}
          {listing.rules.map((rule) => (
            <article key={rule.id}>
              <div className="grow">
                <strong>
                  {rule.agent} may get “{rule.name}”{rule.login ? ' with its username' : ''}
                </strong>
                <small>
                  {rule.item?.title ?? 'Item deleted'} · computer “{rule.host.label || rule.host.id}
                  ” · agent key <code>{rule.key_fingerprint}</code> · up to {rule.hours} hours at a
                  time
                  {rule.until ? ' · rule ends ' + when(rule.until) : ''}
                </small>
              </div>
              <button
                disabled={busy}
                onClick={() =>
                  act('admin/secret-rules/' + rule.id + '?revoke=true', undefined, 'DELETE')
                }
              >
                Remove and revoke
              </button>
            </article>
          ))}
          {signing.length > 0 && <h2>Release signing keys</h2>}
          {signing.map((i) => (
            <article key={i.id}>
              <div className="grow">
                <strong>{i.title}</strong>
                <small>
                  Only {i.release_rules!.agent} on “
                  {i.release_rules!.host.label || 'a removed computer'}” (agent key{' '}
                  <code>{i.release_rules!.key_fingerprint}</code>) · asks every time · one use,
                  within 10 minutes
                  {i.release_rules!.signer ? ' · signs here, the signing key is never sent' : ''}
                </small>
              </div>
              <button
                disabled={busy}
                onClick={() => act('admin/secret-items/' + i.id + '/rules', undefined, 'DELETE')}
              >
                Remove signing rules
              </button>
            </article>
          ))}
        </details>
      )}
    </section>
  )
}

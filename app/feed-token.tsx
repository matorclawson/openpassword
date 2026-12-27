'use client'
// The one token a notification client reads this workspace's waiting list with. It is shown once.
import { useState } from 'react'
import { request } from './console/api'
import { CopyableValue } from './copyable'

export function FeedToken({ created, reload }: { created: number | null; reload: () => Promise<unknown> }) {
  const [token, T] = useState(''),
    [busy, B] = useState(false),
    [error, E] = useState('')
  async function run(f: () => Promise<void>) {
    B(true)
    E('')
    try {
      await f()
    } catch (e) {
      E((e as Error).message)
    } finally {
      // Also after a failure: a token may have been made whose answer was lost.
      await reload().catch(() => {})
      B(false)
    }
  }
  return (
    <section className="authentication">
      <h2>Notification feed</h2>
      <article>
        <div className="grow">
          <strong>Read-only token</strong>
          <small>
            {created ? 'Created ' + new Date(created).toLocaleDateString() : 'None'} · Lists what waits for you: agent and service names only
          </small>
        </div>
        <button type="button" disabled={busy} onClick={() => (!created || confirm('Replace the token? The old one stops working.')) && void run(async () => T((await request('admin/activity-token', {})).token))}>
          {created ? 'Replace' : 'Create'}
        </button>
        {created && (
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              confirm('Revoke the token?') &&
              void run(async () => {
                await request('admin/activity-token', undefined, 'DELETE')
                T('')
              })
            }
          >
            Revoke
          </button>
        )}
      </article>
      {token && <CopyableValue value={token} what="token" />}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}

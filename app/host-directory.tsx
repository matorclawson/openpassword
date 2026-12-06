'use client'
import { useState } from 'react'
type Host = { id: string; label: string; revoked: number; enrolled: number; expires: number }
export function HostDirectory({
  hosts,
  request,
  reload,
}: {
  hosts: Host[]
  request: (path: string, body?: unknown, method?: string) => Promise<any>
  reload: () => Promise<unknown>
}) {
  const [ticket, T] = useState(''),
    [error, E] = useState(''),
    [busy, B] = useState(false)
  async function act(fn: () => Promise<void>) {
    B(true)
    E('')
    try {
      await fn()
      await reload()
    } catch (e) {
      E((e as Error).message)
    } finally {
      B(false)
    }
  }
  return (
    <section className="authentication">
      <h2>Computers</h2>
      <p>
        Connect each computer that runs agents; each agent on it then asks for its own access. Once
        the first computer is connected, agents set up without one stop working until they are
        connected through a computer.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          const label = new FormData(e.currentTarget).get('label')
          void act(async () => T((await request('admin/hosts', { label })).ticket))
        }}
      >
        <label>
          Computer name (Required)
          <input name="label" required maxLength={100} placeholder="Office laptop" />
        </label>
        <button disabled={busy}>Create connection code</button>
      </form>
      {ticket && (
        <section>
          <p>
            On that computer, run <code>openpassword host connect</code> and paste this code within
            ten minutes.
          </p>
          <code>{ticket}</code>
          <button onClick={() => T('')}>Hide code</button>
        </section>
      )}
      {hosts.map((h) => (
        <article key={h.id}>
          <strong>{h.label}</strong>
          <small>
            {h.revoked
              ? 'Revoked'
              : h.enrolled
                ? 'Connected'
                : h.expires > Date.now()
                  ? 'Awaiting enrollment'
                  : 'Expired'}
          </small>
          {!h.revoked && (
            <button
              disabled={busy}
              onClick={() =>
                act(async () => {
                  await request('admin/hosts/' + h.id, undefined, 'DELETE')
                  T('')
                })
              }
            >
              Remove computer {h.label}
            </button>
          )}
        </article>
      ))}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}

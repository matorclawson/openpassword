'use client'
import { useState } from 'react'
type Host = { id: string; label: string; revoked: number; enrolled: number; expires: number }
const hostCommand = 'openpassword host connect'
// Copies one string and says so; a failure tells the person to select it instead.
function CopyButton({ text, what }: { text: string; what: string }) {
  const [state, S] = useState<'idle' | 'copied' | 'failed'>('idle')
  return (
    <button
      type="button"
      onClick={() =>
        navigator.clipboard.writeText(text).then(
          () => S('copied'),
          () => S('failed'),
        )
      }
    >
      {state === 'copied'
        ? 'Copied'
        : state === 'failed'
          ? 'Copy did not work: select it'
          : 'Copy ' + what}
    </button>
  )
}
export function HostDirectory({
  hosts,
  request,
  reload,
}: {
  hosts: Host[]
  request: (path: string, body?: unknown, method?: string) => Promise<any>
  reload: () => Promise<unknown>
}) {
  // The code exists only on this page: the server keeps its digest. It stays here, hidden or shown, until it is used or
  // expires, so hiding it is never final.
  const [ticket, T] = useState(''),
    [shown, V] = useState(true),
    [error, E] = useState(''),
    [busy, B] = useState(false)
  // The code's computer, while it still waits for this code; once connected, removed or expired, the code is dropped.
  const waiting = ticket ? hosts.find((h) => h.id === ticket.slice(0, 36)) : undefined
  const pending =
    ticket && waiting && !waiting.revoked && !waiting.enrolled && waiting.expires > Date.now()
      ? waiting
      : undefined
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
          void act(async () => {
            T((await request('admin/hosts', { label })).ticket)
            V(true)
          })
        }}
      >
        <label>
          Computer name (Required)
          <input name="label" required maxLength={100} placeholder="Office laptop" />
        </label>
        <button disabled={busy}>Create connection code</button>
      </form>
      {pending && (
        <section className="connectionCode">
          <p>On that computer, run this command:</p>
          <code className="setupCommand">{hostCommand}</code>
          <CopyButton text={hostCommand} what="command" />
          <p>
            Then paste this code at its prompt before{' '}
            {new Date(pending.expires).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            })}
            .
          </p>
          {shown ? (
            <>
              <code className="setupCommand">{ticket}</code>
              <CopyButton text={ticket} what="code" />
              <button type="button" onClick={() => V(false)}>
                Hide code
              </button>
            </>
          ) : (
            <button type="button" onClick={() => V(true)}>
              Show code
            </button>
          )}
          <p>
            <small>
              Hiding keeps the code on this page until it is used or expires. If you leave or reload
              the page, it cannot be shown again: remove the computer and create a new code.
            </small>
          </p>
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

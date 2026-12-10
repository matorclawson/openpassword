'use client'
import { useEffect, useState } from 'react'
import { CopyableValue } from './copyable'
import { hostCommands, releasePage, servedDigests, type Digests } from './host-commands'
export { releasePage }
type Host = { id: string; label: string; revoked: number; enrolled: number; expires: number; group_access?: number }
// While a code waits, the panel looks again this often, so the computer shows as connected without a reload.
const waitPoll = 3000
export function HostDirectory({
  hosts,
  managed,
  version,
  packaged,
  request,
  reload,
}: {
  hosts: Host[]
  managed: boolean
  version: string
  // Whether this server runs a packaged release, whose GitHub release notes carry its digests. A source checkout has no
  // release page to compare with, so none is linked.
  packaged: boolean
  request: (path: string, body?: unknown, method?: string) => Promise<any>
  reload: () => Promise<unknown>
}) {
  // The code exists only on this page: the server keeps its digest. It stays here, hidden or shown, until it is used or
  // expires, so hiding it is never final.
  const [ticket, T] = useState(''),
    [shown, V] = useState(true),
    [error, E] = useState(''),
    [busy, B] = useState(false),
    // The served installer and CLI digests, '' while loading, or null when either could not be read: then no block.
    [digest, D] = useState<Digests | null | ''>('')
  useEffect(() => {
    let live = true
    servedDigests((path) => fetch(path, { cache: 'no-store' }).then((r) => (r.ok ? r.text() : '')))
      .then((d) => live && D(d))
      .catch(() => live && D(null))
    return () => {
      live = false
    }
  }, [])
  // The code's computer, while it still waits for this code; once connected, removed or expired, the code is dropped.
  const waiting = ticket ? hosts.find((h) => h.id === ticket.slice(0, 36)) : undefined
  const pending =
    ticket && waiting && !waiting.revoked && !waiting.enrolled && waiting.expires > Date.now()
      ? waiting
      : undefined
  const joined = ticket && waiting && !waiting.revoked && waiting.enrolled ? waiting : undefined
  const pendingId = pending?.id
  useEffect(() => {
    if (!pendingId) return
    const timer = setInterval(() => {
      if (!document.hidden) void reload().catch(() => {})
    }, waitPoll)
    return () => clearInterval(timer)
  }, [pendingId, reload])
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
        Connect each computer that runs agents; each agent on it then asks for its own agent access.
        {managed
          ? ' In this workspace agents always ask through a connected computer.'
          : ' Once the first computer is connected, agents set up without one stop working until they are connected through a computer.'}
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
          {digest ? (
            <>
              <p>
                On {pending.label}, paste these commands into a terminal (Node.js 24+). They install
                the <code>openpassword</code> command, then connect the computer:
              </p>
              <CopyableValue
                value={hostCommands(location.origin, digest)}
                what="commands"
                multiline
              />
              <p className="cliDigest">
                <small>
                  These commands run only OpenPassword v{version}&apos;s installer, digest{' '}
                  <code className="installerDigest">{digest.installer}</code>, and it installs only that
                  version&apos;s command, digest <code className="commandDigest">{digest.cli}</code>.{' '}
                  {packaged ? (
                    <>
                      To check them once, compare both with the digests on the{' '}
                      <a href={releasePage(version)} target="_blank" rel="noreferrer">
                        v{version} release page
                      </a>
                      .
                    </>
                  ) : (
                    <span className="unpackaged">
                      This server runs from a source checkout, not a packaged release, so there is no release page
                      to compare them with; they are only this server&apos;s claim.
                    </span>
                  )}
                </small>
              </p>
            </>
          ) : digest === null ? (
            <p role="alert">
              The digests of the installer and the openpassword command could not be read, so the commands are not
              shown. Reload the page to try again.
            </p>
          ) : (
            <p>Loading the commands…</p>
          )}
          <p>
            At its prompt, paste this code before{' '}
            {new Date(pending.expires).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            })}
            . Leave the terminal open: it keeps the computer connected. Agents on it set the same{' '}
            <code>OPENPASSWORD_BROKER</code> and <code>OPENPASSWORD_HOST_SOCKET</code>, then run{' '}
            <code>openpassword pair</code>.
          </p>
          {shown ? (
            <>
              <CopyableValue value={ticket} what="code" />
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
      {joined && (
        <p role="status">{joined.label} is connected. Agents on it can now ask for agent access.</p>
      )}
      {hosts.map((h) => (
        <article key={h.id}>
          <strong>{h.label}</strong>
          <small>
            {h.revoked
              ? 'Removed'
              : h.enrolled
                ? 'Connected'
                : h.expires > Date.now()
                  ? 'Waiting for the computer'
                  : 'Code expired'}
            {!h.revoked && !!h.group_access && ' · other accounts in a group can use this computer’s key'}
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

'use client'
import { useEffect, useState } from 'react'
import { CopyableValue } from './copyable'
type Host = { id: string; label: string; revoked: number; enrolled: number; expires: number }
// The bridge socket sits in the CLI's own host folder, which `host connect` creates private to this account, so the
// command runs as it stands on a fresh computer. Agents on the computer need these same two settings.
const socket = '"$HOME/.config/openpassword/hosts/bridge.sock"'
// The block first installs the command with the client installer, pinned to this release's CLI digest: the installer
// refuses any other bundle. The pin is this server's claim; the owner can compare it once with the GitHub release notes,
// which carry the same digest. Every line is chained, so a failed download or a refused bundle stops the block there.
const hostCommands = (origin: string, digest: string) =>
  [
    'installer=$(mktemp) &&',
    'curl -fsS ' + origin + '/update-client.sh -o "$installer" &&',
    'OPENPASSWORD_BROKER=' + origin + ' OPENPASSWORD_CLI_SHA256=' + digest + ' sh "$installer" &&',
    'rm -f "$installer" &&',
    'export PATH="$HOME/.local/bin:$PATH" &&',
    'export OPENPASSWORD_BROKER=' + origin + ' &&',
    'export OPENPASSWORD_HOST_SOCKET=' + socket + ' &&',
    'openpassword host connect && openpassword host serve',
  ].join('\n')
// The release whose notes carry the same digest; tags are named v<version>.
export const releasePage = (version: string) =>
  'https://github.com/rodriveracom/openpassword/releases/tag/v' + version
// While a code waits, the panel looks again this often, so the computer shows as connected without a reload.
const waitPoll = 3000
export function HostDirectory({
  hosts,
  managed,
  version,
  request,
  reload,
}: {
  hosts: Host[]
  managed: boolean
  version: string
  request: (path: string, body?: unknown, method?: string) => Promise<any>
  reload: () => Promise<unknown>
}) {
  // The code exists only on this page: the server keeps its digest. It stays here, hidden or shown, until it is used or
  // expires, so hiding it is never final.
  const [ticket, T] = useState(''),
    [shown, V] = useState(true),
    [error, E] = useState(''),
    [busy, B] = useState(false),
    // The served CLI's digest, '' while loading, or null when it could not be read: then no block is offered.
    [digest, D] = useState<string | null>('')
  useEffect(() => {
    let live = true
    fetch('/openpassword-cli.sha256', { cache: 'no-store' })
      .then((r) => (r.ok ? r.text() : ''))
      .then((t) => live && D(/^[0-9a-f]{64}$/.test(t.trim()) ? t.trim() : null))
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
                  The installer accepts only OpenPassword v{version}&apos;s command, digest{' '}
                  <code>{digest}</code>. To check it once, compare it with the digest on the{' '}
                  <a href={releasePage(version)} target="_blank" rel="noreferrer">
                    v{version} release page
                  </a>
                  .
                </small>
              </p>
            </>
          ) : digest === null ? (
            <p role="alert">
              The digest of the openpassword command could not be read, so the commands are not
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

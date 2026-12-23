'use client'
import { useEffect, useState, type FormEvent } from 'react'

type Tool = { name: string; description: string; digest: string; read_only: boolean }
type Server = { id: string; label: string; url: string; listed: number | null; tools: Tool[] }
type Request = (path: string, body?: unknown, method?: string) => Promise<any>

// The owner's remote MCP servers: sign in once, then see what tools each one offers. No agent can call them yet.
export function RemoteMcp({ request }: { request: Request }) {
  const [servers, S] = useState<Server[]>(),
    [error, E] = useState(''),
    [busy, B] = useState(false)
  const load = async () => S(await request('admin/mcp'))
  useEffect(() => {
    load().catch((e) => E((e as Error).message))
  }, [])
  async function work(f: () => Promise<void>) {
    if (busy) return
    B(true)
    E('')
    try {
      await f()
    } catch (e) {
      E((e as Error).message)
    } finally {
      B(false)
    }
  }
  function connect(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    void work(async () => {
      const a = await request('admin/mcp', { label: f.get('label'), url: f.get('url') })
      location.assign(a.url)
    })
  }
  return (
    <section className="panel">
      <div className="toolbar">
        <h2>Remote MCP servers</h2>
      </div>
      <p>Sign in to a server once and see the tools it offers. Agents cannot call them yet.</p>
      {error && <p role="alert">{error}</p>}
      {servers?.map((s) => (
        <article key={s.id}>
          <div className="grow">
            <strong>{s.label}</strong>
            <small>{s.url}</small>
            {s.listed ? (
              <details>
                <summary>{s.tools.length} tools</summary>
                <ul>
                  {s.tools.map((t) => (
                    <li key={t.name}>
                      <code>{t.name}</code>
                      {t.read_only ? ' (says it only reads)' : ''} {t.description}
                    </li>
                  ))}
                </ul>
              </details>
            ) : (
              <small>The tool list has not been read.</small>
            )}
          </div>
          <div className="actions">
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void work(async () => {
                  await request('admin/mcp/' + s.id + '/tools', {})
                  await load()
                })
              }
            >
              Read tools again
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (!confirm('Remove ' + s.label + ' and its sign-in?')) return
                void work(async () => {
                  await request('admin/mcp/' + s.id, undefined, 'DELETE')
                  await load()
                })
              }}
            >
              Remove
            </button>
          </div>
        </article>
      ))}
      <form onSubmit={connect}>
        <label>
          Name
          <input name="label" required maxLength={200} />
        </label>
        <label>
          Server address
          <input name="url" type="url" required placeholder="https://mcp.example.com/mcp" />
        </label>
        <button type="submit" disabled={busy}>
          Connect
        </button>
      </form>
    </section>
  )
}

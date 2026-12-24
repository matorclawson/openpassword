'use client'
import { useEffect, useState, type FormEvent } from 'react'

type Tool = { name: string; description: string; digest: string; read_only: boolean }
type Grant = { grant_id: string; label: string; tool: string; digest: string; ask: number; daily_cap: number }
type Pending = { id: string; agent: string; tool: string; hash: string; arguments: unknown }
type Server = {
  id: string
  label: string
  url: string
  listed: number | null
  tools: Tool[]
  grants: Grant[]
  pending: Pending[]
}
type Agent = { id: string; label: string }
type Request = (path: string, body?: unknown, method?: string) => Promise<any>

// One agent access and the tools of one server it may call.
function Allow({ server, agents, busy, save }: { server: Server; agents: Agent[]; busy: boolean; save: (body: object) => void }) {
  const [agent, A] = useState('')
  const given = (tool: Tool) =>
    server.grants.find((g) => g.grant_id === agent && g.tool === tool.name && g.digest === tool.digest)
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    save({
      grant_id: agent,
      tools: server.tools
        .filter((t) => f.get('use:' + t.name))
        .map((t) => ({
          name: t.name,
          digest: t.digest,
          ask: !!f.get('ask:' + t.name),
          daily_cap: Number(f.get('cap:' + t.name)),
        })),
    })
  }
  return (
    <details>
      <summary>Allow tools</summary>
      <label>
        Agent access
        <select value={agent} onChange={(e) => A(e.target.value)}>
          <option value="">Choose one</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label}
            </option>
          ))}
        </select>
      </label>
      {agent && (
        <form key={agent + server.grants.length} onSubmit={submit}>
          <ul>
            {server.tools.map((t) => (
              <li key={t.name}>
                <label>
                  <input type="checkbox" name={'use:' + t.name} defaultChecked={!!given(t)} /> <code>{t.name}</code>
                </label>
                <label>
                  <input type="checkbox" name={'ask:' + t.name} defaultChecked={given(t) ? !!given(t)!.ask : !t.read_only} />{' '}
                  Ask me every time
                </label>
                <label>
                  Calls a day
                  <input type="number" name={'cap:' + t.name} min={1} max={10000} defaultValue={given(t)?.daily_cap ?? 20} />
                </label>
                <small>{t.description}</small>
              </li>
            ))}
          </ul>
          <button type="submit" disabled={busy}>
            Save
          </button>
        </form>
      )}
    </details>
  )
}

// The owner's remote MCP servers: sign in once, give agent access chosen tools, and answer the calls that wait.
export function RemoteMcp({ request, agents }: { request: Request; agents: Agent[] }) {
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
      <p>Sign in to a server once, then allow agent access the tools it may call.</p>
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
            {s.pending.map((c) => (
              <div key={c.id}>
                <strong>
                  {c.agent} asks to call <code>{c.tool}</code>
                </strong>
                <pre>{JSON.stringify(c.arguments, null, 2)}</pre>
                <div className="actions">
                  {(['approve', 'deny'] as const).map((verb) => (
                    <button
                      key={verb}
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void work(async () => {
                          await request('admin/mcp/calls/' + c.id + '/' + verb, { shown_sha256: c.hash })
                          await load()
                        })
                      }
                    >
                      {verb === 'approve' ? 'Approve' : 'Deny'}
                    </button>
                  ))}
                </div>
              </div>
            ))}
            {!!s.tools.length && (
              <Allow
                server={s}
                agents={agents}
                busy={busy}
                save={(body) =>
                  void work(async () => {
                    await request('admin/mcp/' + s.id + '/grants', body)
                    await load()
                  })
                }
              />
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

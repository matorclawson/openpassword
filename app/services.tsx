'use client'
// Connected services (remote MCP servers) as vault items: a row in the vault list, and a page that says who can use it.
import { ServiceAccess } from './service-access'
import { ServiceAsk } from './service-asks'
import { useCallback, useEffect, useState } from 'react'
import { ArrowLeft, ChevronDown, ChevronRight, Plug } from 'lucide-react'

type Tool = { name: string; description: string; digest: string; read_only: boolean }
type Given = { grant_id: string; label: string; tool: string; digest: string; ask: number; daily_cap: number }
type Pending = { id: string; agent: string; tool: string; hash: string; arguments: unknown }
export type Service = {
  id: string
  label: string
  url: string
  listed: number | null
  tools: Tool[]
  grants: Given[]
  pending: Pending[]
  asks: Ask[]
}
export type Ask = { grant_id: string; agent: string; host: string; created: number }
export type Agent = { id: string; label: string; host?: string }
type Request = (path: string, body?: unknown, method?: string) => Promise<any>

export const isService = (id: string) => id.startsWith('mcp_')
const hostOf = (url: string) => new URL(url).host
const count = (n: number, one: string) => n + ' ' + one + (n === 1 ? '' : 's')

export function useServices(request: Request, enabled: boolean, revision: number | string) {
  const [servers, S] = useState<Service[]>(),
    [error, E] = useState('')
  const load = useCallback(async () => {
    if (!enabled) return
    try {
      S(await request('admin/mcp'))
      E('')
    } catch (e) {
      E((e as Error).message)
    }
  }, [enabled, request])
  useEffect(() => {
    void load()
  }, [load, revision])
  return { servers: enabled ? servers : [], error, load }
}

export function ServiceRow({ service, current }: { service: Service; current: boolean }) {
  const agents = new Set(service.grants.map((g) => g.grant_id)).size
  return (
    <div className="vaultRowWrap">
      <a
        id={'row-' + service.id}
        className="vaultRow"
        aria-current={current ? 'page' : undefined}
        href={'/vault/' + service.id}
        onClick={(e) => {
          if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
          e.preventDefault()
          history.pushState(null, '', e.currentTarget.href)
        }}
      >
        <span className="serviceMark" aria-hidden="true">
          <Plug size={19} />
        </span>
        <span className="rowText">
          <strong>{service.label}</strong>
          <small>Connected service · {agents ? count(agents, 'agent') : 'no agents yet'}</small>
        </span>
        {service.pending.length + service.asks.length > 0 && (
          <span className="pill warn">{service.pending.length + service.asks.length} waiting</span>
        )}
      </a>
    </div>
  )
}

export function ServiceDetail({
  service,
  agents,
  request,
  reload,
  reference,
  actions,
}: {
  service: Service
  agents: Agent[]
  request: Request
  reload: () => Promise<void>
  // What names this service to an agent: title, id and workspace, never a stored value.
  reference: string
  actions?: React.ReactNode
}) {
  const [error, E] = useState(''),
    [busy, B] = useState(false)
  async function work(f: () => Promise<unknown>) {
    B(true)
    E('')
    try {
      await f()
      await reload()
    } catch (e) {
      E((e as Error).message)
    } finally {
      B(false)
    }
  }
  return (
    <div className="vaultContent reader service">
      <a
        className="backlink"
        href="/vault"
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey) return
          e.preventDefault()
          history.pushState(null, '', '/vault')
        }}
      >
        <ArrowLeft size={16} /> Back to vault
      </a>
      <div className="serviceHead">
        <span className="serviceMark" aria-hidden="true">
          <Plug size={22} />
        </span>
        <div>
          <h1>{service.label}</h1>
          <small>Signed in · {hostOf(service.url)}</small>
        </div>
      </div>
      {actions}
      {error && <p role="alert">{error}</p>}
      {service.pending.length + service.asks.length > 0 && (
        <section>
          <h2>Waiting for you</h2>
          {service.asks.map((a) => (
            <ServiceAsk key={a.grant_id} service={service} ask={a} request={request} done={reload} />
          ))}
          {service.pending.map((c) => (
            <div className="serviceCard" key={c.id}>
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
                      void work(() => request('admin/mcp/calls/' + c.id + '/' + verb, { shown_sha256: c.hash }))
                    }
                  >
                    {verb === 'approve' ? 'Approve' : 'Deny'}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </section>
      )}
      <ServiceAccess service={service} agents={agents} request={request} reload={reload} reference={reference} />
      <section>
        <h2>About</h2>
        <div className="serviceCard">
          {service.listed ? (
            <details>
              <summary>{count(service.tools.length, 'tool')}</summary>
              <ul className="toolList">
                {service.tools.map((t) => (
                  <li key={t.name}>
                    <ToolText tool={t} />
                  </li>
                ))}
              </ul>
            </details>
          ) : (
            <p>The tool list has not been read.</p>
          )}
          <small>{service.url}</small>
          <div className="actions">
            <button type="button" disabled={busy} onClick={() => void work(() => request('admin/mcp/' + service.id + '/tools', {}))}>
              Read tools again
            </button>
            <button
              type="button"
              className="removeAction"
              disabled={busy}
              onClick={() => {
                if (!confirm('Remove ' + service.label + ' and its sign-in?')) return
                void work(async () => {
                  await request('admin/mcp/' + service.id, undefined, 'DELETE')
                  history.pushState(null, '', '/vault')
                })
              }}
            >
              Remove
            </button>
          </div>
        </div>
      </section>
    </div>
  )
}

// One line; the server's full wording only when asked for.
function ToolText({ tool }: { tool: Tool }) {
  const [more, M] = useState(false)
  return (
    <>
      <button type="button" className="toolText" aria-expanded={more} onClick={() => M(!more)}>
        <code>{tool.name}</code>
        <small>{tool.description}</small>
        {more ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
      </button>
      {more && (
        <div className="toolMore">
          <p>{tool.description}</p>
        </div>
      )}
    </>
  )
}

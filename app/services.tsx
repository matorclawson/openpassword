'use client'
// Connected services (remote MCP servers) as vault items: a row in the vault list, and a page that says who can use it.
import { ServiceAccess } from './service-access'
import { ServiceAsk } from './service-asks'
import { BudgetAskCard, Pricing, UnsettledCall } from './service-budget'
import { McpCallCard } from './service-calls'
import { useCallback, useEffect, useState } from 'react'
import { ArrowLeft, ChevronDown, ChevronRight, Plug } from 'lucide-react'

type Tool = { name: string; description: string; digest: string; read_only: boolean }
type Given = { grant_id: string; label: string; tool: string; digest: string; ask: number; daily_cap: number }
type Pending = { id: string; agent: string; tool: string; hash: string; arguments: unknown; created: number; unpriced?: boolean }
export type Service = {
  id: string
  label: string
  url: string
  listed: number | null
  tools: Tool[]
  grants: Given[]
  pending: Pending[]
  asks: Ask[]
  budgets: { grant_id: string; cap_microusd: number; expires: number | null; revoked: number | null; used: number; held: number; unknown: number }[]
  budget_asks: BudgetAsk[]
  unsettled: Unsettled[]
  pricing: { source: string; as_of: string; stale: boolean; microusd_per_credit: number; tools: { name: string; credits: number }[] } | null
}
export type Ask = { grant_id: string; agent: string; host: string; created: number; budget_microusd?: number | null }
export type BudgetAsk = {
  grant_id: string
  server_id: string
  server: string
  agent: string
  host: string
  amount_microusd: number | null
  created: number
  budget: { cap_microusd: number; used: number } | null
}
export type Unsettled = { call_id: string; agent: string; tool: string; amount_microusd: number | null; at: number; kind: 'held' | 'unknown' }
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

const waitingOn = (s: Service) => s.pending.length + s.asks.length + s.budget_asks.length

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
        {waitingOn(service) > 0 && (
          <span className="pill warn">{waitingOn(service)} waiting</span>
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
  answered,
  actions,
}: {
  service: Service
  agents: Agent[]
  request: Request
  reload: () => Promise<void>
  // What names this service to an agent: title, id and workspace, never a stored value.
  reference: string
  // Something waiting was answered here.
  answered: (said: string) => Promise<unknown>
  actions?: React.ReactNode
}) {
  const [error, E] = useState(''),
    [busy, B] = useState(false)
  const done = async (said: string) => {
    await answered(said)
    await reload()
  }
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
      {waitingOn(service) > 0 && (
        <section>
          <h2>Waiting for you</h2>
          {service.asks.map((a) => (
            <ServiceAsk key={a.grant_id} service={service} ask={a} request={request} done={done} />
          ))}
          {service.budget_asks.map((a) => (
            <BudgetAskCard key={a.grant_id + a.created} ask={a} request={request} done={done} />
          ))}
          {service.pending.map((c) => (
            <McpCallCard
              key={c.id}
              call={{ ...c, server_id: service.id, server: service.label }}
              request={request}
              done={done}
            />
          ))}
        </section>
      )}
      <ServiceAccess service={service} agents={agents} request={request} reload={reload} reference={reference} />
      {service.unsettled.length > 0 && (
        <section>
          <h2>Calls to account for</h2>
          {service.unsettled.map((c) => (
            <UnsettledCall key={c.call_id} call={c} request={request} done={done} />
          ))}
        </section>
      )}
      <Pricing key={service.id} service={service} request={request} reload={reload} />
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

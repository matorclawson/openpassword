'use client'
// Connected services (remote MCP servers) as vault items: a row in the vault list, a page that says who can use it, and
// one drawer that says which tools an agent may call.
import { ServiceAsk } from './service-asks'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, ChevronDown, ChevronRight, Plug, Plus, X } from 'lucide-react'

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

// Room for a third pane: the list, what the service is, and which tools an agent may call.
const threePanes = '(min-width: 1280px)'
function useThreePanes() {
  const [wide, set] = useState(() => matchMedia(threePanes).matches)
  useEffect(() => {
    const media = matchMedia(threePanes)
    const read = () => set(media.matches)
    read()
    media.addEventListener('change', read)
    return () => media.removeEventListener('change', read)
  }, [])
  return wide
}

export const isService = (id: string) => id.startsWith('mcp_')
const hostOf = (url: string) => new URL(url).host
// A day's calls: a whole number the server accepts.
const calls = (typed: string) => Math.max(1, Math.min(10000, Math.trunc(Number(typed)) || 1))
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

function summary(tools: Given[]) {
  const asks = tools.filter((t) => t.ask).length
  return (
    count(tools.length, 'tool') +
    (asks === 0 ? ' · never asks you' : asks === tools.length ? ' · always asks you' : ' · asks you for ' + asks)
  )
}

export function ServiceDetail({
  service,
  agents,
  request,
  reload,
  actions,
}: {
  service: Service
  agents: Agent[]
  request: Request
  reload: () => Promise<void>
  actions?: React.ReactNode
}) {
  const [drawer, D] = useState<string | null>(null),
    [saved, V] = useState(''),
    [error, E] = useState(''),
    [busy, B] = useState(false),
    // Counts saves and cancels, so that the pane starts again from what the service holds now.
    [round, R] = useState(0)
  const wide = useThreePanes()
  const beside = wide && agents.length > 0 && service.tools.length > 0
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
  const given = [...new Set(service.grants.map((g) => g.grant_id))].map((id) => ({
    id,
    label: service.grants.find((g) => g.grant_id === id)!.label,
    host: agents.find((a) => a.id === id)?.host,
    tools: service.grants.filter((g) => g.grant_id === id),
  }))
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
      {saved && (
        <p className="savedNote" role="status">
          {saved}
        </p>
      )}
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
      <section>
        <h2>Who can use it</h2>
        <div className="serviceCard people">
          {given.map((a) => {
            // The server changes tools only for access a connected computer holds; other rows are for reading.
            const open = agents.some((x) => x.id === a.id)
            return (
              <button type="button" key={a.id} disabled={!open} onClick={() => D(a.id)}>
                <span>
                  <strong>{a.label}</strong>
                  <small>{a.host ?? 'Not connected: it cannot call these tools'}</small>
                </span>
                <span className="pill">{summary(a.tools)}</span>
                {open && <ChevronRight size={16} />}
              </button>
            )
          })}
          {!given.length && <p>No agent can use it yet.</p>}
        </div>
        {!agents.length ? (
          <p>
            An agent can be added once it has <a href="/agent-access">access from a connected computer</a>.
          </p>
        ) : (
          !!service.tools.length && (
            <button type="button" className="primary" onClick={() => D('')}>
              <Plus size={16} /> Add agent
            </button>
          )
        )}
      </section>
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
      {(drawer !== null || beside) && (
        <AccessDrawer
          key={(beside ? 'pane ' : 'sheet ') + (drawer ?? '') + ' ' + round}
          beside={beside}
          service={service}
          agents={agents}
          first={drawer || agents.find((a) => !given.some((g) => g.id === a.id))?.id || agents[0]?.id || ''}
          request={request}
          close={() => {
            D(null)
            R((n) => n + 1)
          }}
          done={async (text) => {
            V(text)
            await reload()
            D(null)
            R((n) => n + 1)
          }}
          reload={reload}
        />
      )}
    </div>
  )
}

// One line; the server's full wording only when asked for.
function ToolText({ tool, open }: { tool: Tool; open?: React.ReactNode }) {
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
          {open}
        </div>
      )}
    </>
  )
}

type Choice = { on: boolean; ask?: boolean; cap?: number }
// Each tool as it was worded when the owner looked: that is what is sent, so a tool that has changed since is refused.
const seenOf = (service: Service) => Object.fromEntries(service.tools.map((t) => [t.name, t.digest]))
type Draft = { every: boolean; cap: number; tools: Record<string, Choice> }

function draftOf(service: Service, agent: string): Draft {
  const mine = service.grants.filter((g) => g.grant_id === agent)
  const caps = mine.map((g) => g.daily_cap)
  const cap = [...caps].sort((a, b) => caps.filter((c) => c === b).length - caps.filter((c) => c === a).length)[0] ?? 20
  const every = mine.length > 0 && mine.every((g) => g.ask)
  return {
    every,
    cap,
    tools: Object.fromEntries(
      service.tools.map((t) => {
        const g = mine.find((g) => g.tool === t.name && g.digest === t.digest)
        if (!g) return [t.name, { on: false }]
        const ask = !!g.ask
        return [
          t.name,
          { on: true, ask: ask === (every || !t.read_only) ? undefined : ask, cap: g.daily_cap === cap ? undefined : g.daily_cap },
        ]
      }),
    ),
  }
}

function AccessDrawer({
  service,
  agents,
  first,
  request,
  close,
  done,
  reload,
  beside,
}: {
  beside: boolean
  service: Service
  agents: Agent[]
  first: string
  request: Request
  close: () => void
  done: (text: string) => Promise<void>
  reload: () => Promise<void>
}) {
  const [agent, A] = useState(first),
    [draft, F] = useState(() => draftOf(service, first)),
    [seen, V] = useState(() => seenOf(service)),
    [also, O] = useState<string[]>([]),
    [completed, K] = useState<string[]>([]),
    [filter, Q] = useState(''),
    [only, S] = useState(false),
    [busy, B] = useState(false),
    [error, E] = useState(''),
    [more, M] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const sheet = dialog.current
    if (!sheet) return
    if (!beside) sheet.showModal()
    else {
      // The pane is part of the page: opening it does not take the focus.
      const held = document.activeElement as HTMLElement | null
      sheet.show()
      if (held && held !== document.body) held.focus({ preventScroll: true })
      else (document.activeElement as HTMLElement | null)?.blur()
    }
    return () => sheet.close()
  }, [])
  const saved = JSON.stringify(draftOf(service, agent))
  const dirty = JSON.stringify(draft) !== saved || also.length > 0
  const offered = seenOf(service)
  const changed = Object.keys(draft.tools).filter((tool) => draft.tools[tool].on && seen[tool] !== offered[tool])
  const chosen = service.tools.filter((t) => draft.tools[t.name]?.on && seen[t.name] === t.digest)
  const eligible = new Set(agents.map((a) => a.id))
  const targets = [agent, ...also].filter((id) => !completed.includes(id))
  const primaryMissing = !eligible.has(agent)
  const agentUnavailable = targets.includes(agent) && primaryMissing
  const additionalUnavailable = targets.some((id) => id !== agent && !eligible.has(id))
  const had = service.grants.some((g) => g.grant_id === agent)
  const name = (id: string) => agents.find((a) => a.id === id)?.label ?? id
  const discard = () => !dirty || confirm('Discard the changes you have not saved?')
  const set = (tool: string, change: Partial<Choice>) =>
    F({ ...draft, tools: { ...draft.tools, [tool]: { ...draft.tools[tool], ...change } } })
  const selectTool = (tool: Tool, on: boolean) => {
    if (seen[tool.name] === tool.digest) {
      set(tool.name, { on })
      return
    }
    F({ ...draft, tools: { ...draft.tools, [tool.name]: { on } } })
    V({ ...seen, [tool.name]: tool.digest })
  }
  const choose = (allow: (t: Tool) => boolean) => {
    const tools = { ...draft.tools }
    const digests = { ...seen }
    for (const tool of service.tools) {
      const choice = tools[tool.name]
      const changedDigest = Object.hasOwn(seen, tool.name) && seen[tool.name] !== tool.digest
      // Bulk choices may clear a changed tool, but only the individual switch accepts its new wording.
      tools[tool.name] = { ...choice, on: allow(tool) && (!changedDigest || !!choice?.on) }
      if (!changedDigest) digests[tool.name] = tool.digest
    }
    F({ ...draft, tools })
    V(digests)
  }
  const clearChanged = () => {
    const tools = { ...draft.tools }
    for (const name of changed) delete tools[name]
    F({ ...draft, tools })
  }
  async function save() {
    if (busy || agentUnavailable || additionalUnavailable || changed.length || !targets.length) return
    B(true)
    E('')
    const tools = chosen.map((t) => ({
      name: t.name,
      digest: seen[t.name],
      ask: draft.tools[t.name].ask ?? (draft.every || !t.read_only),
      daily_cap: draft.tools[t.name].cap ?? draft.cap,
    }))
    const kept: string[] = []
    try {
      for (const id of targets) {
        await request('admin/mcp/' + service.id + '/grants', { grant_id: id, tools })
        kept.push(id)
      }
    } catch (e) {
      const savedIds = [...completed, ...kept]
      K(savedIds)
      E((savedIds.length ? 'Saved for ' + savedIds.map(name).join(', ') + ' only. ' : 'Nothing was saved. ') + (e as Error).message)
      await reload()
      return
    } finally {
      B(false)
    }
    const names = kept.map(name).join(', ')
    await done(
      completed.length
        ? 'Saved for ' + names + '. Earlier changes were kept for ' + completed.map(name).join(', ') + '.'
        : tools.length
          ? 'Saved. ' + names + ' can use ' + count(tools.length, 'tool') + ' of ' + service.label + '.'
          : 'Saved. ' + names + ' can no longer use ' + service.label + '.',
    )
  }
  const shown = service.tools.filter(
    (t) =>
      (!only || draft.tools[t.name]?.on) &&
      (t.name + ' ' + t.description).toLowerCase().includes(filter.toLowerCase()),
  )
  // Beside the page nothing stops a click elsewhere, so unsaved switches are asked about before one leaves them.
  const unsaved = beside && dirty
  useEffect(() => {
    if (!unsaved) return
    const leave = (e: Event) => {
      const to = (e.target as HTMLElement).closest('a[href], .serviceCard.people button, .primary, .signout')
      if (!to || dialog.current?.contains(to)) return
      if (confirm('Discard the changes you have not saved?')) return
      e.preventDefault()
      e.stopPropagation()
    }
    const unload = (e: Event) => e.preventDefault()
    document.addEventListener('click', leave, true)
    window.addEventListener('beforeunload', unload)
    return () => {
      document.removeEventListener('click', leave, true)
      window.removeEventListener('beforeunload', unload)
    }
  }, [unsaved])
  return (
    <dialog
      ref={dialog}
      data-unsaved={unsaved || undefined}
      className={beside ? 'drawer switchboard' : 'drawer'}
      aria-label={'Agent access to ' + service.label}
      onCancel={(e) => {
        e.preventDefault()
        if (discard()) close()
      }}
    >
      <header>
        <h2>Agent access to {service.label}</h2>
        {!beside && (
          <button type="button" aria-label="Close" onClick={() => discard() && close()}>
            <X size={18} />
          </button>
        )}
      </header>
      <div className="drawerBody">
        <label>
          Agent
          <select
            value={agent}
            onChange={(e) => {
              if (!discard()) return
              A(e.target.value)
              F(draftOf(service, e.target.value))
              V(seenOf(service))
              O([])
              K([])
              E('')
            }}
          >
            {primaryMissing && (
              <option value={agent} disabled>
                Selected agent is unavailable{completed.includes(agent) ? ' (saved)' : ''}
              </option>
            )}
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
                {a.host ? ' · ' + a.host : ''}
              </option>
            ))}
          </select>
        </label>
        {agentUnavailable && <p role="status">Select an available agent to save access.</p>}
        <div className="controlBar">
          <div className="picks" role="group" aria-label="Quick choices">
            <button type="button" aria-label="All read-only" onClick={() => choose((t) => t.read_only)}>
              Read-only
            </button>
            <button type="button" onClick={() => choose(() => true)}>Select all</button>
            <button type="button"
              onClick={() => {
                F({
                  ...draft,
                  tools: Object.fromEntries(Object.entries(draft.tools).map(([name, choice]) => [name, { ...choice, on: false }])),
                })
              }}
            >Clear</button>
          </div>
        </div>
        <small>&ldquo;Read-only&rdquo; is what {hostOf(service.url)} says about its own tools.</small>
        {/* On a phone these fold into one line, so the tools have the room. */}
        <button type="button" className="policyToggle" aria-expanded={more} onClick={() => M(!more)}>
          <span>
            {agents.length > 1 ? 'Policy & other agents' : 'Policy'}: {draft.every ? 'Every time' : 'Before changes'} ·{' '}
            {draft.cap}/tool/day{also.length > 0 && ' · +' + count(also.length, 'agent')}
          </span>
          {more ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
        </button>
        <div className="policy" data-open={more}>
          <div className="defaults">
            <label>
              Ask me
              <select value={draft.every ? 'every' : 'changes'} onChange={(e) => F({ ...draft, every: e.target.value === 'every' })}>
                <option value="changes">Before changes</option>
                <option value="every">Every time</option>
              </select>
            </label>
            <label>
              Calls a day, each tool
              <input
                type="number"
                min={1}
                max={10000}
                value={draft.cap}
                onChange={(e) => F({ ...draft, cap: calls(e.target.value) })}
              />
            </label>
          </div>
          {agents.length > 1 && (
            <div className="also">
              <span>Same for</span>
              {agents
                .filter((a) => a.id !== agent)
                .map((a) => (
                  <label key={a.id} className="chip">
                    <input
                      type="checkbox"
                      checked={also.includes(a.id)}
                      disabled={completed.includes(a.id)}
                      onChange={(e) => O(e.target.checked ? [...also, a.id] : also.filter((x) => x !== a.id))}
                    />
                    {a.label}
                    {completed.includes(a.id) ? ' (saved)' : service.grants.some((g) => g.grant_id === a.id) ? ' (replaces)' : ''}
                  </label>
                ))}
            </div>
          )}
          {!!completed.length && <small>Changes here apply to agents whose access has not been saved yet.</small>}
        </div>
        <div className="findBar">
          <input type="search" aria-label="Find a tool" placeholder="Find a tool" value={filter} onChange={(e) => Q(e.target.value)} />
          <div className="segmented" role="group" aria-label="Tools shown">
            <button type="button" aria-pressed={!only} onClick={() => S(false)}>
              All <span>{service.tools.length}</span>
            </button>
            <button type="button" aria-pressed={only} onClick={() => S(true)}>
              Selected <span>{chosen.length}</span>
            </button>
          </div>
        </div>
        {!!changed.length && (
          <div>
            <p role="status">Some selected tools changed or are no longer offered. Review and select them again, or clear those selections.</p>
            <button type="button" onClick={clearChanged}>Clear changed selections</button>
          </div>
        )}
        {!shown.length && <p>{only && !filter ? 'No tools are selected.' : 'No tool matches.'}</p>}
        <ul className="toolList">
          {shown.map((t) => (
            <li key={t.name}>
              {/* The label makes the whole cell beside the line the switch's target. */}
              <label className="toolSwitch">
                <input
                  type="checkbox"
                  role="switch"
                  aria-label={'Allow ' + t.name}
                  checked={!!draft.tools[t.name]?.on && seen[t.name] === t.digest}
                  onChange={(e) => selectTool(t, e.target.checked)}
                />
              </label>
              <div>
                <ToolText
                  tool={t}
                  open={seen[t.name] === t.digest && (
                    <div className="defaults">
                      <label>
                        Ask me
                        <select
                          value={String(draft.tools[t.name]?.ask ?? '')}
                          onChange={(e) => set(t.name, { ask: e.target.value === '' ? undefined : e.target.value === 'true' })}
                        >
                          <option value="">As above</option>
                          <option value="true">Every time</option>
                          <option value="false">Never</option>
                        </select>
                      </label>
                      <label>
                        Calls a day
                        <input
                          type="number"
                          min={1}
                          max={10000}
                          placeholder={String(draft.cap)}
                          value={draft.tools[t.name]?.cap ?? ''}
                          onChange={(e) =>
                            set(t.name, { cap: e.target.value ? calls(e.target.value) : undefined })
                          }
                        />
                      </label>
                    </div>
                  )}
                />
              </div>
            </li>
          ))}
        </ul>
      </div>
      <footer>
        {error && (
          <div className="saveError">
          <p role="alert">{error}</p>
          <button
            type="button"
            className="quietPill"
            disabled={busy}
            onClick={async () => {
              B(true)
              try {
                await request('admin/mcp/' + service.id + '/tools', {})
                await reload()
                E('')
              } catch (e) {
                E((e as Error).message)
              } finally {
                B(false)
              }
            }}
          >
            Read tools again
          </button>
          </div>
        )}
        {additionalUnavailable && (
          <div>
            <p role="status">An additional agent is no longer available.</p>
            <button type="button" onClick={() => O(also.filter((id) => eligible.has(id)))}>
              Remove unavailable agents from this change
            </button>
          </div>
        )}
        <div className="saveBar">
          <span aria-live="polite">
            {count(chosen.length, 'tool')} selected
            {dirty ? ' · not saved' + (completed.length ? ' for ' + targets.map(name).join(', ') : '') : ''}
          </span>
          {(!beside || dirty) && (
            <button type="button" onClick={() => discard() && close()}>
              Cancel
            </button>
          )}
          <button
            type="button"
            className="primary"
            disabled={busy || agentUnavailable || additionalUnavailable || !!changed.length || !targets.length || !dirty || (!chosen.length && !had)}
            onClick={() => void save()}
          >
            {chosen.length || !had ? 'Save access' : 'Remove access'}
          </button>
        </div>
      </footer>
    </dialog>
  )
}

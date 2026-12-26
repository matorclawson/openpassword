'use client'
// Who can use a connected service, and the one sheet that allows an agent. Two levels by convention; anything else a
// grant already holds is shown as custom and left alone until the owner picks a level for it.
import { useEffect, useRef, useState } from 'react'
import { MoreHorizontal, Plus } from 'lucide-react'
import type { Agent, Service } from './services'
import { CopyButton } from './copyable'
import { agentAddress } from './agent-address'

type Request = (path: string, body?: unknown, method?: string) => Promise<any>
type Level = 'read' | 'full'
const levelName = { read: 'Read-only', full: 'Full access' }
const count = (n: number, one: string) => n + ' ' + one + (n === 1 ? '' : 's')
const toolsAt = (service: Service, level: Level) =>
  service.tools.filter((t) => level === 'full' || t.read_only).map((t) => ({ name: t.name, digest: t.digest }))

// A level is the whole of it: its tools, asking exactly before a change, at the default daily cap.
function held(service: Service, grants: Service['grants']) {
  const is = (level: Level) => {
    const wanted = toolsAt(service, level)
    return (
      wanted.length === grants.length &&
      wanted.every((t) => {
        const g = grants.find((x) => x.tool === t.name && x.digest === t.digest)
        return !!g && g.daily_cap === 20 && !!g.ask === !service.tools.find((x) => x.name === t.name)!.read_only
      })
    )
  }
  if (is('read')) return levelName.read
  if (is('full')) return levelName.full
  const asks = grants.filter((g) => g.ask).length
  return 'Custom · ' + count(grants.length, 'tool') + (asks ? ', asks for ' + asks : ', never asks')
}

export function ServiceAccess({ service, agents, request, reload, reference }: { service: Service; agents: Agent[]; request: Request; reload: () => Promise<void>; reference: string }) {
  const [adding, A] = useState(false),
    [busy, B] = useState(false),
    [note, N] = useState(''),
    // What the last save gave, one line for each agent, to hand on. Nothing in it is secret.
    [handoff, G] = useState(''),
    [error, E] = useState('')
  const given = [...new Set(service.grants.map((g) => g.grant_id))].map((id) => {
    const grants = service.grants.filter((g) => g.grant_id === id)
    return { id, label: grants[0].label, host: agents.find((a) => a.id === id)?.host, level: held(service, grants) }
  })
  const summary = (agent: string, host: string | undefined, level: string) => {
    const broker = agentAddress(location.origin)
    return 'OpenPassword access: ' + agent + (host ? ' on ' + host : '') + ' can use ' + service.label + ': ' + level + '. ' + reference + '.' + (broker ? ' Broker: ' + broker : '')
  }
  async function save(ids: string[], level: Level | null, tools: { name: string; digest: string }[]) {
    B(true)
    E('')
    N('')
    G('')
    const done: string[] = []
    const name = (id: string) => agents.find((a) => a.id === id)?.label ?? given.find((a) => a.id === id)?.label ?? id
    try {
      for (const id of ids) {
        await request('admin/mcp/' + service.id + '/grants', { grant_id: id, tools })
        done.push(id)
      }
      N(
        level
          ? done.map(name).join(', ') + ' can use ' + service.label + ': ' + levelName[level] + '.'
          : done.map(name).join(', ') + ' can no longer use ' + service.label + '.',
      )
      if (level) G(done.map((id) => summary(name(id), agents.find((a) => a.id === id)?.host, levelName[level])).join('\n'))
      A(false)
    } catch (e) {
      E((done.length ? 'Saved for ' + done.map(name).join(', ') + ' only. ' : 'Nothing was saved. ') + (e as Error).message)
    } finally {
      await reload()
      B(false)
    }
  }
  return (
    <section>
      <div className="accessHead">
        <h2>Who can use it</h2>
        {!!agents.length && !!service.tools.length && (
          <button type="button" className="primary" onClick={() => A(true)}>
            <Plus size={16} /> Allow agent
          </button>
        )}
      </div>
      {note && (
        <div className="savedNote">
          <span role="status">{note}</span>
          {handoff && <CopyButton key={handoff} value={handoff} label="Copy" />}
        </div>
      )}
      {error && !adding && <p role="alert">{error}</p>}
      <div className="serviceCard people">
        {given.map((a) => {
          // The server changes tools only for access a connected computer holds; other rows are for reading.
          const open = agents.some((x) => x.id === a.id)
          const change = (level: Level) => {
            if (a.level.startsWith('Custom') && !confirm('Replace the custom settings of ' + a.label + '?')) return
            void save([a.id], level, toolsAt(service, level))
          }
          return (
            <div className="accessRow" key={a.id}>
              <span>
                <strong>{a.label}</strong>
                <small>{a.host ?? 'Not connected: it cannot call these tools'}</small>
              </span>
              <span className="pill">{a.level}</span>
              {open && (
                <details className="rowMenu">
                  <summary aria-label={'Change or remove ' + a.label}>
                    <MoreHorizontal size={16} />
                  </summary>
                  <div>
                    {(['read', 'full'] as const).map((level) => (
                      <button type="button" key={level} disabled={busy || !toolsAt(service, level).length} onClick={() => change(level)}>
                        {levelName[level]}
                      </button>
                    ))}
                    <CopyButton value={summary(a.label, a.host, a.level)} label="Copy access summary" />
                    <button
                      type="button"
                      className="removeAction"
                      disabled={busy}
                      onClick={() => confirm('Remove ' + a.label + ' from ' + service.label + '?') && void save([a.id], null, [])}
                    >
                      Remove
                    </button>
                  </div>
                </details>
              )}
            </div>
          )
        })}
        {!given.length && <p>No agent can use it yet.</p>}
      </div>
      {!agents.length && (
        <p>
          An agent can be added once it has <a href="/agent-access">access from a connected computer</a>.
        </p>
      )}
      {adding && (
        <AllowSheet
          service={service}
          agents={agents.filter((a) => !given.some((g) => g.id === a.id))}
          busy={busy}
          error={error}
          close={() => {
            A(false)
            E('')
          }}
          allow={save}
        />
      )}
    </section>
  )
}

function AllowSheet({
  service,
  agents,
  busy,
  error,
  close,
  allow,
}: {
  service: Service
  agents: Agent[]
  busy: boolean
  error: string
  close: () => void
  allow: (ids: string[], level: Level, tools: { name: string; digest: string }[]) => Promise<void>
}) {
  // What was on the screen when the sheet opened is what is allowed: a tool that changes after is refused.
  const [shown] = useState(service)
  const reading = toolsAt(shown, 'read').length
  const [level, L] = useState<Level>(reading ? 'read' : 'full'),
    [picked, P] = useState<string[]>([]),
    [filter, F] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => dialog.current?.showModal(), [])
  // An agent saved by a partial attempt has left the sheet, so a retry must not send it again.
  const chosen = picked.filter((id) => agents.some((a) => a.id === id))
  const found = agents.filter((a) => (a.label + ' ' + (a.host ?? '')).toLowerCase().includes(filter.toLowerCase()))
  return (
    <dialog ref={dialog} className="allowSheet" aria-label={'Allow an agent to use ' + shown.label} onCancel={(e) => (e.preventDefault(), close())}>
      <h2>Allow agent · {shown.label}</h2>
      <input type="search" aria-label="Find an agent" placeholder={'Find an agent (' + agents.length + ')'} value={filter} onChange={(e) => F(e.target.value)} />
      <div className="agentPicks">
        {found.map((a) => (
          <label key={a.id}>
            <input type="checkbox" checked={picked.includes(a.id)} onChange={(e) => P(e.target.checked ? [...picked, a.id] : picked.filter((x) => x !== a.id))} />
            <span>
              {a.label}
              <small>{a.host}</small>
            </span>
          </label>
        ))}
        {!found.length && <p>{agents.length ? 'No agent matches.' : 'Every connected agent already has access.'}</p>}
      </div>
      <div className="levels" role="radiogroup" aria-label="Access">
        {(['read', 'full'] as const).map((l) => (
          <label key={l}>
            <input type="radio" name="level" checked={level === l} disabled={l === 'read' && !reading} onChange={() => L(l)} />
            <span>
              <strong>{levelName[l]}</strong>
              <small>
                {l === 'read'
                  ? count(reading, 'tool') + ' the service marks as only reading. Never asks you.'
                  : 'All ' + count(shown.tools.length, 'tool') + '. Asks you before anything changes.'}
              </small>
            </span>
          </label>
        ))}
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="sheetActions">
        <button type="button" onClick={close}>
          Cancel
        </button>
        <button type="button" className="primary" disabled={busy || !chosen.length} onClick={() => void allow(chosen, level, toolsAt(shown, level))}>
          Allow {chosen.length ? count(chosen.length, 'agent') : 'agent'}
        </button>
      </div>
    </dialog>
  )
}

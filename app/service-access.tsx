'use client'
// Who can use a connected service, and the one sheet that allows an agent. Four levels by convention; anything else a
// grant already holds is shown as custom and left alone until the owner picks a level for it.
import { useEffect, useRef, useState } from 'react'
import { MoreHorizontal, Plus } from 'lucide-react'
import type { Agent, Service } from './services'
import { CopyButton } from './copyable'
import { dollars } from './money'
import { BudgetPick, typedBudget } from './service-budget'

type Request = (path: string, body?: unknown, method?: string) => Promise<any>
type Level = 'read' | 'full' | 'budget' | 'uncapped'
type Budget = { cap_microusd: number; expires?: number }
type Tools = { name: string; digest: string; ask?: boolean; daily_cap?: number }[]
const levelName = { read: 'Read-only', full: 'Ask each time', budget: 'Budget', uncapped: 'Full access, uncapped' }
const count = (n: number, one: string) => n + ' ' + one + (n === 1 ? '' : 's')
const toolsAt = (service: Service, level: Level): Tools =>
  service.tools
    .filter((t) => level !== 'read' || t.read_only)
    .map((t) => ({ name: t.name, digest: t.digest, ...(level === 'uncapped' ? { ask: false, daily_cap: 10000 } : {}) }))
const running = (b: Service['budgets'][number]) => !b.revoked && (b.expires === null || Date.now() < b.expires)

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
  if (grants.length === service.tools.length && grants.every((g) => !g.ask && g.daily_cap === 10000)) return levelName.uncapped
  const asks = grants.filter((g) => g.ask).length
  return 'Custom · ' + count(grants.length, 'tool') + (asks ? ', asks for ' + asks : ', never asks')
}

export function ServiceAccess({ service, agents, request, reload, reference }: { service: Service; agents: Agent[]; request: Request; reload: () => Promise<void>; reference: string }) {
  const [adding, A] = useState(false),
    [busy, B] = useState(false),
    [note, N] = useState(''),
    // What the last save gave, one line for each agent, to hand on. Nothing in it is secret.
    [handoff, G] = useState(''),
    [error, E] = useState(''),
    [topping, T] = useState<string>()
  const given = [...new Set(service.grants.map((g) => g.grant_id))].map((id) => {
    const grants = service.grants.filter((g) => g.grant_id === id)
    const budget = service.budgets.find((b) => b.grant_id === id)
    const level = !budget ? held(service, grants) : running(budget) ? levelName.budget : 'Budget ended · asks before paying'
    return { id, label: grants[0].label, host: agents.find((a) => a.id === id)?.host, level, budget }
  })
  // No server address: the console's own need not be the one agents call, and a connected computer already holds its own.
  const summary = (agent: string, host: string | undefined, level: string) =>
    'OpenPassword access: ' + agent + (host ? ' on ' + host : '') + ' can use ' + service.label + ': ' + level + '. ' + reference + '.'
  async function end(id: string, label: string) {
    B(true)
    E('')
    N('')
    try {
      await request('admin/mcp/' + service.id + '/budgets/' + id, undefined, 'DELETE')
      N('Budget ended: paid calls by ' + label + ' ask you each time.')
    } catch (e) {
      E((e as Error).message)
    } finally {
      await reload()
      B(false)
    }
  }
  async function save(ids: string[], level: Level | null, tools: Tools, budget?: Budget) {
    B(true)
    E('')
    N('')
    G('')
    const done: string[] = []
    const name = (id: string) => agents.find((a) => a.id === id)?.label ?? given.find((a) => a.id === id)?.label ?? id
    try {
      for (const id of ids) {
        await request('admin/mcp/' + service.id + '/grants', { grant_id: id, tools, ...(budget ? { budget } : {}) })
        done.push(id)
      }
      N(
        level
          ? done.map(name).join(', ') + ' can use ' + service.label + ': ' + said(level, budget) + '.'
          : done.map(name).join(', ') + ' can no longer use ' + service.label + '.',
      )
      if (level) G(done.map((id) => summary(name(id), agents.find((a) => a.id === id)?.host, said(level, budget))).join('\n'))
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
              <span className="accessLevel">
                <span className="pill">{a.level}</span>
                {a.budget && <Spent budget={a.budget} />}
              </span>
              {open && (
                <details className="rowMenu">
                  <summary aria-label={'Change or remove ' + a.label}>
                    <MoreHorizontal size={16} />
                  </summary>
                  <div>
                    <button type="button" disabled={busy || !service.pricing} onClick={(e) => (e.currentTarget.closest('details')!.removeAttribute('open'), T(a.id))}>
                      {a.budget && running(a.budget) ? 'Top up' : 'Set a budget'}
                    </button>
                    {a.budget && running(a.budget) && (
                      <button type="button" disabled={busy} onClick={() => confirm('End the budget of ' + a.label + '? Paid calls will ask you.') && void end(a.id, a.label)}>
                        Revoke budget
                      </button>
                    )}
                    {(['read', 'full', 'uncapped'] as const).map((level) => (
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
      {topping && (
        <TopUp
          key={topping}
          label={given.find((a) => a.id === topping)?.label ?? topping}
          budget={given.find((a) => a.id === topping)?.budget}
          close={() => T(undefined)}
          save={async (cap, was) => {
            try {
              await request('admin/mcp/' + service.id + '/budgets', { grant_id: topping, cap_microusd: cap, was })
            } catch (e) {
              // Show what the budget is now before the owner tries again.
              await reload()
              throw e
            }
            T(undefined)
            E('')
            G('')
            N((given.find((a) => a.id === topping)?.label ?? topping) + ' has a budget of ' + dollars(cap) + '.')
            await reload()
          }}
        />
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
  allow: (ids: string[], level: Level, tools: Tools, budget?: Budget) => Promise<void>
}) {
  // What was on the screen when the sheet opened is what is allowed: a tool that changes after is refused.
  const [shown] = useState(service)
  const reading = toolsAt(shown, 'read').length
  const [level, L] = useState<Level>(reading ? 'read' : 'full'),
    [picked, P] = useState<string[]>([]),
    [filter, F] = useState(''),
    [amount, M] = useState('5'),
    [days, D] = useState(0)
  const cap = typedBudget(amount)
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
        {(['read', 'full', 'budget', 'uncapped'] as const).map((l) => (
          <label key={l}>
            <input type="radio" name="level" checked={level === l} disabled={(l === 'read' && !reading) || (l === 'budget' && !shown.pricing)} onChange={() => L(l)} />
            <span>
              <strong>{levelName[l]}</strong>
              <small>
                {l === 'read'
                  ? count(reading, 'tool') + ' the service marks as only reading. Never asks you.'
                  : l === 'full'
                    ? 'All ' + count(shown.tools.length, 'tool') + '. Asks you before anything changes.'
                    : l === 'budget'
                      ? shown.pricing
                        ? 'Spends up to an amount without asking.'
                        : 'No price list for this service yet.'
                      : 'Never asks and has no spending limit.'}
              </small>
            </span>
          </label>
        ))}
      </div>
      {level === 'budget' && (
        <div className="budgetChoice">
          <BudgetPick value={amount} set={M} label="Budget for each agent" />
          <select aria-label="Budget lasts" value={days} onChange={(e) => D(Number(e.target.value))}>
            <option value={0}>Until used up or revoked</option>
            <option value={1}>For 24 hours</option>
            <option value={7}>For 7 days</option>
            <option value={30}>For 30 days</option>
          </select>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="sheetActions">
        <button type="button" onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          className="primary"
          disabled={busy || !chosen.length || (level === 'budget' && cap === null)}
          onClick={() =>
            void allow(chosen, level, toolsAt(shown, level), level === 'budget' ? { cap_microusd: cap!, ...(days ? { expires: Date.now() + days * 86400000 } : {}) } : undefined)
          }
        >
          Allow {chosen.length ? count(chosen.length, 'agent') : 'agent'}
        </button>
      </div>
    </dialog>
  )
}

const said = (level: Level, budget?: Budget) => (budget ? 'Budget of ' + dollars(budget.cap_microusd) : levelName[level])

function Spent({ budget }: { budget: Service['budgets'][number] }) {
  return (
    <>
      <small>
        {dollars(budget.used)} of {dollars(budget.cap_microusd)}
        {budget.unknown > 0 && ' · ' + count(budget.unknown, 'call') + ' of unknown cost'}
      </small>
      <meter min={0} max={budget.cap_microusd || 1} value={Math.min(budget.used, budget.cap_microusd || 1)} aria-label="Budget used" />
    </>
  )
}

function TopUp({ label, budget, close, save }: { label: string; budget?: Service['budgets'][number]; close: () => void; save: (cap: number, was: number) => Promise<void> }) {
  const [amount, A] = useState('5'),
    [busy, B] = useState(false),
    [error, E] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => dialog.current?.showModal(), [])
  const more = !!budget && running(budget),
    typed = typedBudget(amount),
    cap = typed === null ? null : typed + (more ? budget!.cap_microusd : 0)
  return (
    <dialog ref={dialog} className="allowSheet" aria-label={(more ? 'Top up ' : 'Budget for ') + label} onCancel={(e) => (e.preventDefault(), close())}>
      <h2>
        {more ? 'Top up' : 'Set a budget'} · {label}
      </h2>
      {more && <small>{dollars(budget!.used) + ' of ' + dollars(budget!.cap_microusd) + ' used'}</small>}
      <BudgetPick value={amount} set={A} label={more ? 'Add' : 'Budget'} />
      {error && <p role="alert">{error}</p>}
      <div className="sheetActions">
        <button type="button" onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          className="primary"
          disabled={busy || cap === null}
          onClick={() => {
            B(true)
            save(cap!, more ? budget!.cap_microusd : 0).catch((e) => {
              E((e as Error).message)
              B(false)
            })
          }}
        >
          {cap === null ? 'Save' : (more ? 'Top up to ' : 'Set ') + dollars(cap)}
        </button>
      </div>
    </dialog>
  )
}

'use client'
// Money on a connected service: choosing a budget, answering a request for one, saying what a held call cost, and what
// each credit costs. Amounts are integer millionths of a dollar; people type and read dollars.
import { useState } from 'react'
import { budgetMicro, dollars, microDollars } from './money'
import type { BudgetAsk, Service, Unsettled } from './services'

type Request = (path: string, body?: unknown, method?: string) => Promise<any>

const PRESETS = ['1', '5', '20']
export const asTyped = (micro: number) => String(micro / 1e6)
// The typed amount, or null while it is not one a budget can be.
export function typedBudget(typed: string) {
  try {
    return budgetMicro(typed)
  } catch {
    return null
  }
}

export function BudgetPick({ value, set, label }: { value: string; set: (v: string) => void; label: string }) {
  const [custom, C] = useState(!PRESETS.includes(value))
  return (
    <div className="budgetPick" role="group" aria-label={label}>
      {PRESETS.map((p) => (
        <button type="button" key={p} aria-pressed={!custom && value === p} onClick={() => (C(false), set(p))}>
          ${p}
        </button>
      ))}
      <button type="button" aria-pressed={custom} onClick={() => C(true)}>
        Custom
      </button>
      {custom && <input inputMode="decimal" aria-label={label + ' in US dollars'} placeholder="USD" value={value} onChange={(e) => set(e.target.value)} />}
    </div>
  )
}

export function BudgetAskCard({ ask, request, done }: { ask: BudgetAsk; request: Request; done: (said: string) => Promise<unknown> }) {
  const [amount, A] = useState(ask.amount_microusd ? asTyped(ask.amount_microusd) : '5'),
    [busy, B] = useState(false),
    [error, E] = useState('')
  const add = typedBudget(amount),
    cap = add === null ? null : (ask.budget?.cap_microusd ?? 0) + add
  async function answer(path: string, body: object, said: string) {
    B(true)
    E('')
    try {
      await request('admin/mcp/' + ask.server_id + path, body)
      await done(said)
    } catch (e) {
      E((e as Error).message)
    } finally {
      B(false)
    }
  }
  const title = ask.agent + (ask.budget ? ' needs more budget on ' : ' asks for a budget on ') + ask.server
  return (
    <div className="serviceCard" role="group" aria-label={title}>
      <strong>{title}</strong>
      <small>
        {ask.budget && dollars(ask.budget.used) + ' of ' + dollars(ask.budget.cap_microusd) + ' used · '}
        {ask.amount_microusd ? 'Asks for ' + dollars(ask.amount_microusd) : 'A call did not fit'} · From {ask.host}
      </small>
      <BudgetPick value={amount} set={A} label={ask.budget ? 'Add' : 'Budget'} />
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button
          type="button"
          className="primary"
          disabled={busy || cap === null}
          onClick={() =>
            void answer('/budgets', { grant_id: ask.grant_id, cap_microusd: cap, asked: ask.created, was: ask.budget?.cap_microusd ?? 0 }, ask.agent + ' has a budget of ' + dollars(cap!) + ' on ' + ask.server + '.')
          }
        >
          {cap === null ? 'Top up' : ask.budget ? 'Top up to ' + dollars(cap) : 'Allow ' + dollars(cap)}
        </button>
        <button type="button" disabled={busy} onClick={() => void answer('/budget-asks/' + ask.grant_id + '/refuse', { asked: ask.created }, 'Refused: no more money for ' + ask.agent + ' on ' + ask.server + '.')}>
          Refuse
        </button>
      </div>
    </div>
  )
}

// A call still to be accounted for. Held: the answer never came. Unknown: it ran and nobody knows the price.
export function UnsettledCall({ call, request, done }: { call: Unsettled; request: Request; done: (said: string) => Promise<unknown> }) {
  const [amount, A] = useState(call.amount_microusd === null ? '' : asTyped(call.amount_microusd)),
    [note, N] = useState(''),
    // One id for the card, so a retry records the cost once.
    [entry] = useState(() => crypto.randomUUID()),
    [busy, B] = useState(false),
    [error, E] = useState('')
  const held = call.kind === 'held'
  async function send(path: 'spend' | 'correct', body: () => object, said: string) {
    B(true)
    E('')
    try {
      await request('admin/mcp/calls/' + call.call_id + '/' + path, { ...body(), note: note.trim() })
      await done(said)
    } catch (e) {
      E((e as Error).message)
    } finally {
      B(false)
    }
  }
  const title = call.agent + ' · ' + call.tool
  return (
    <div className="serviceCard" role="group" aria-label={title}>
      <strong>
        {call.agent} · <code>{call.tool}</code>
      </strong>
      <small>
        {held ? (call.amount_microusd === null ? 'No answer came, cost unknown' : 'No answer came, ' + dollars(call.amount_microusd) + ' held') : 'Unknown cost'} ·{' '}
        {new Date(call.at).toLocaleString()}
      </small>
      <div className="settleFields">
        <input inputMode="decimal" aria-label="Cost in US dollars" placeholder="Cost, USD" value={amount} onChange={(e) => A(e.target.value)} />
        <input aria-label="How you know" placeholder="How you know" maxLength={500} value={note} onChange={(e) => N(e.target.value)} />
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button
          type="button"
          className="primary"
          disabled={busy || !amount.trim() || !note.trim()}
          onClick={() =>
            void send(
              held ? 'spend' : 'correct',
              () => ({ amount_microusd: microDollars(amount), ...(held ? {} : { entry_id: entry }) }),
              'Cost recorded for ' + title + '.',
            )
          }
        >
          {held ? 'Charged' : 'Record cost'}
        </button>
        {held && (
          <button type="button" disabled={busy || !note.trim()} onClick={() => void send('spend', () => ({ release: true }), 'Released: ' + title + ' was not charged.')}>
            Not charged
          </button>
        )}
      </div>
    </div>
  )
}

export function Pricing({ service, request, reload }: { service: Service; request: Request; reload: () => Promise<void> }) {
  const pricing = service.pricing
  const [rate, R] = useState(pricing ? asTyped(pricing.microusd_per_credit) : ''),
    [busy, B] = useState(false),
    [error, E] = useState('')
  if (!pricing) return null
  async function save() {
    B(true)
    E('')
    try {
      await request('admin/mcp/' + service.id + '/rate', { microusd_per_credit: microDollars(rate) })
      await reload()
    } catch (e) {
      E((e as Error).message)
    } finally {
      B(false)
    }
  }
  return (
    <section>
      <h2>Pricing</h2>
      <div className="serviceCard">
        {pricing.stale && <p role="alert">This price list is out of date: paid calls ask each time.</p>}
        <label className="rateRow">
          US dollars per credit
          <input inputMode="decimal" value={rate} onChange={(e) => R(e.target.value)} />
          <button type="button" disabled={busy || !rate.trim()} onClick={() => void save()}>
            Save
          </button>
        </label>
        {error && <p role="alert">{error}</p>}
        <details>
          <summary>Priced tools</summary>
          <ul className="toolList">
            {pricing.tools.map((t) => (
              <li key={t.name}>
                <code>{t.name}</code> {t.credits ? t.credits + (t.credits === 1 ? ' credit' : ' credits') : 'free'}
              </li>
            ))}
          </ul>
        </details>
        <small>
          A budget caps this estimate, not the provider’s bill. <a href={pricing.source} rel="noreferrer" target="_blank">Source</a>, {pricing.as_of}.
        </small>
      </div>
    </section>
  )
}

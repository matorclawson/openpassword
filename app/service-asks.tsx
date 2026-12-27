'use client'
// An agent asking to use a connected service, answered wherever it is shown. The owner picks a level; the tools sent are
// the ones this page was drawn from, so a tool that has changed since is refused.
import { useState } from 'react'
import { dollars } from './money'
import { asTyped, BudgetPick, typedBudget } from './service-budget'
import type { Ask, Service } from './services'

type Request = (path: string, body?: unknown, method?: string) => Promise<any>

export function ServiceAsk({ service, ask, request, done }: { service: Service; ask: Ask; request: Request; done: (said: string) => Promise<unknown> }) {
  const reading = service.tools.filter((t) => t.read_only)
  const [level, L] = useState<'read' | 'full' | 'budget'>(ask.budget_microusd && service.pricing ? 'budget' : reading.length ? 'read' : 'full'),
    [amount, M] = useState(ask.budget_microusd ? asTyped(ask.budget_microusd) : '5'),
    [busy, B] = useState(false),
    [error, E] = useState('')
  const tools = level === 'read' ? reading : service.tools
  const cap = typedBudget(amount)
  async function answer(path: string, body: object, said: string) {
    B(true)
    E('')
    try {
      await request('admin/mcp/' + service.id + path, body)
      await done(said)
    } catch (e) {
      E((e as Error).message)
    } finally {
      B(false)
    }
  }
  return (
    <div className="serviceCard" role="group" aria-label={ask.agent + ' asks to use ' + service.label}>
      <strong>
        {ask.agent} asks to use {service.label}
      </strong>
      <small>
        From {ask.host}
        {ask.budget_microusd ? ' · asks for a budget of ' + dollars(ask.budget_microusd) : ''}
      </small>
      <label>
        Access{' '}
        <select value={level} onChange={(e) => L(e.target.value as typeof level)}>
          {!!reading.length && <option value="read">Read-only: {reading.length} tools, never asks you</option>}
          <option value="full">Ask each time: {service.tools.length} tools, asks you before changes</option>
          {service.pricing && <option value="budget">Budget: spends up to an amount without asking</option>}
        </select>
      </label>
      {level === 'budget' && <BudgetPick value={amount} set={M} label="Budget" />}
      <small>“Read-only” is what the service says about its own tools.</small>
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button
          type="button"
          className="primary"
          disabled={busy || !tools.length || (level === 'budget' && cap === null)}
          onClick={() =>
            void answer(
              '/grants',
              { grant_id: ask.grant_id, asked: ask.created, tools: tools.map((t) => ({ name: t.name, digest: t.digest })), ...(level === 'budget' ? { budget: { cap_microusd: cap } } : {}) },
              ask.agent + ' can use ' + service.label + ': ' + (level === 'budget' ? 'Budget of ' + dollars(cap!) : level === 'full' ? 'Ask each time' : 'Read-only') + '.',
            )
          }
        >
          Allow
        </button>
        <button type="button" disabled={busy} onClick={() =>
            void answer('/asks/' + ask.grant_id + '/refuse', { asked: ask.created }, 'Refused: ' + ask.agent + ' cannot use ' + service.label + '.')
          }>
          Refuse
        </button>
      </div>
    </div>
  )
}

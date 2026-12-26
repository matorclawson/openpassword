'use client'
// An agent asking to use a connected service, answered wherever it is shown. The owner picks one of two levels; the tools
// sent are the ones this page was drawn from, so a tool that has changed since is refused.
import { useState } from 'react'
import type { Ask, Service } from './services'

type Request = (path: string, body?: unknown, method?: string) => Promise<any>

export function ServiceAsk({ service, ask, request, done }: { service: Service; ask: Ask; request: Request; done: (said: string) => Promise<unknown> }) {
  const reading = service.tools.filter((t) => t.read_only)
  const [full, F] = useState(!reading.length),
    [busy, B] = useState(false),
    [error, E] = useState('')
  const tools = full ? service.tools : reading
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
      <small>From {ask.host}</small>
      <label>
        Access{' '}
        <select value={full ? 'full' : 'read'} onChange={(e) => F(e.target.value === 'full')}>
          {!!reading.length && <option value="read">Read-only: {reading.length} tools, never asks you</option>}
          <option value="full">Full access: {service.tools.length} tools, asks you before changes</option>
        </select>
      </label>
      <small>“Read-only” is what the service says about its own tools.</small>
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button
          type="button"
          className="primary"
          disabled={busy || !tools.length}
          onClick={() =>
            void answer(
              '/grants',
              { grant_id: ask.grant_id, asked: ask.created, tools: tools.map((t) => ({ name: t.name, digest: t.digest })) },
              ask.agent + ' can use ' + service.label + ': ' + (full ? 'Full access' : 'Read-only') + '.',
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

'use client'
// A tool call that waits for the owner, decided wherever it is shown.
import { useState } from 'react'

export type McpCall = {
  id: string
  server_id: string
  server: string
  tool: string
  hash: string
  arguments: unknown
  // Why the agent says it is calling.
  reason?: string
  agent: string
  created: number
  // Under a budget, a call whose price nobody knows.
  unpriced?: boolean
}

type Request = (path: string, body?: unknown, method?: string) => Promise<any>

export function McpCallCard({ call, request, done }: { call: McpCall; request: Request; done: (said: string) => Promise<unknown> }) {
  const [busy, B] = useState(false),
    [error, E] = useState('')
  async function decide(verb: 'approve' | 'deny') {
    B(true)
    E('')
    const what = call.tool + ' for ' + call.agent + ' on ' + call.server
    try {
      await request('admin/mcp/calls/' + call.id + '/' + verb, { shown_sha256: call.hash })
      await done(
        verb === 'approve'
          ? 'Approved: ' + what + '. It runs when the agent asks again, within an hour.'
          : 'Denied: ' + what + '. It will not run.',
      )
    } catch (e) {
      E((e as Error).message)
    } finally {
      B(false)
    }
  }
  return (
    <div className="serviceCard" role="group" aria-label={call.agent + ' asks to call ' + call.tool + ' on ' + call.server}>
      <strong>
        {call.agent} asks to call <code>{call.tool}</code> on {call.server}
      </strong>
      {call.reason ? (
        <figure className="callReason">
          <figcaption>{call.agent} says</figcaption>
          <blockquote>{call.reason}</blockquote>
        </figure>
      ) : (
        <p>No reason was given.</p>
      )}
      {call.unpriced && <p>No known price: the budget does not limit this call.</p>}
      {Object.keys((call.arguments ?? {}) as object).length ? <pre>{JSON.stringify(call.arguments, null, 2)}</pre> : <p>No parameters</p>}
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button type="button" className="primary" disabled={busy} onClick={() => void decide('approve')}>
          Approve
        </button>
        <button type="button" disabled={busy} onClick={() => void decide('deny')}>
          Deny
        </button>
      </div>
    </div>
  )
}

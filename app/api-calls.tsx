'use client'
// A call to a connected HTTP API that waits for the owner, decided wherever it is shown.
import { useState } from 'react'

export type ApiCall = {
  id: string
  hash: string
  api: string
  origin: string
  agent: string
  method: string
  path: string
  query?: string
  headers?: Record<string, string>
  body?: string
  // Why the agent says it is calling.
  reason?: string
  created: number
}

type Request = (path: string, body?: unknown, method?: string) => Promise<any>

export function ApiCallCard({ call, request, done }: { call: ApiCall; request: Request; done: (said: string) => Promise<unknown> }) {
  const [busy, B] = useState(false),
    [error, E] = useState('')
  const what = call.method + ' ' + call.path + ' for ' + call.agent + ' on ' + call.api
  async function decide(verb: 'approve' | 'deny') {
    B(true)
    E('')
    try {
      await request('admin/apis/calls/' + call.id + '/' + verb, { shown_sha256: call.hash })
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
    <div className="serviceCard" role="group" aria-label={call.agent + ' asks to call ' + call.api}>
      <strong>
        {call.agent} asks to call {call.api}
      </strong>
      {/* Exactly what is sent, apart from the key. */}
      <pre className="setupCommand">
        {call.method + ' ' + call.origin + call.path + (call.query ? '?' + call.query : '')}
        {Object.entries(call.headers ?? {}).map(([name, value]) => '\n' + name + ': ' + value)}
        {call.body ? '\n\n' + call.body : ''}
      </pre>
      {call.reason && (
        <figure className="callReason">
          <figcaption>{call.agent} says</figcaption>
          <blockquote>{call.reason}</blockquote>
        </figure>
      )}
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

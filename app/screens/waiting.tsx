// What waits for this person's answer, wherever it is shown.
import { ChevronRight } from 'lucide-react'
import { describeAction } from '../action-words'
import { requestAnchor } from '../activity-names'
import type { Workspace } from '../console/types'

export const waitingCount = (w: Workspace) =>
  w.role === 'viewer'
    ? 0
    : w.requests.length +
      w.approvals.length +
      (w.deposits?.length ?? 0) +
      (w.key_requests?.length ?? 0) +
      (w.service_requests?.length ?? 0) +
      (w.mcp_calls?.length ?? 0) +
      (w.api_calls?.length ?? 0) +
      (w.budget_requests?.length ?? 0) +
      (w.host_requests?.length ?? 0)

// What the request calls its own subject, so two requests for one action can be told apart.
function named(preview: unknown) {
  const p = (preview ?? {}) as Record<string, unknown>
  const value = p.name ?? p.subject ?? p.title
  return typeof value === 'string' ? value : ''
}

// Overview lists what waits, one line each; each is answered on its own page.
export function Waiting({ w }: { w: Workspace }) {
  if (!waitingCount(w)) return null
  const row = (key: string, title: string, detail: string, href: string) => (
    <a className="waitingRow" key={key} href={href}>
      <span className="grow">
        <strong>{title}</strong>
        <small>{detail}</small>
      </span>
      <ChevronRight size={16} aria-hidden="true" />
    </a>
  )
  return (
    <section className="pinned waitingList" aria-labelledby="waiting-heading">
      <div className="toolbar flex">
        <h2 id="waiting-heading">Waiting for you</h2>
        <a href="/approvals">Review all</a>
      </div>
      {w.requests.map((r) =>
        row(r.id, r.label + ' asks for access', 'From ' + r.host, '/approvals#' + requestAnchor(r.id)),
      )}
      {(w.host_requests ?? []).map((h) =>
        row(h.id, h.label + ' is asking to connect again', 'It was removed from this workspace', '/computers/approve/' + h.id),
      )}
      {(w.deposits ?? []).map((d) =>
        row(d.id, 'Add a key for ' + d.provider_name, d.label, '/deposits/' + d.id),
      )}
      {(w.service_requests ?? []).map((s) =>
        row(s.server_id + s.grant_id, s.agent + ' asks to use ' + s.server, 'From ' + s.host, '/approvals'),
      )}
      {(w.budget_requests ?? []).map((b) =>
        row(b.server_id + b.grant_id + 'budget', b.agent + ' asks for budget on ' + b.server, 'From ' + b.host, '/approvals'),
      )}
      {(w.mcp_calls ?? []).map((c) =>
        row(c.id, c.agent + ' → ' + c.server, ['Call ' + c.tool, c.reason].filter(Boolean).join(' · '), '/approvals'),
      )}
      {(w.api_calls ?? []).map((c) =>
        row(c.id, c.agent + ' → ' + c.api, [c.method + ' ' + c.path, c.reason].filter(Boolean).join(' · '), '/approvals'),
      )}
      {w.approvals.map((a) =>
        row(
          a.id,
          (w.grants.find((g) => g.id === a.actor)?.label ?? 'An agent') +
            ' → ' +
            (w.connections.find((c) => c.id === a.conn)?.label ?? a.conn),
          [describeAction(a.op), named(a.preview)].filter(Boolean).join(' · '),
          '/approvals/' + a.id,
        ),
      )}
      {(w.key_requests?.length ?? 0) > 0 &&
        row('keys', 'Key requests waiting: ' + w.key_requests?.length, 'An agent asks to use a key', '/approvals')}
    </section>
  )
}

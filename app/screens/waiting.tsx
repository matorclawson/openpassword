// What waits for this person's answer, wherever it is shown.
import type { ReactNode } from 'react'
import type { DepositView } from '../../server/deposits'
import { requestAnchor } from '../activity-names'
import { actionButton as btn } from '../console/parts'
import type { Approval, Workspace } from '../console/types'

export const waitingCount = (w: Workspace) =>
  w.role === 'viewer'
    ? 0
    : w.requests.length +
      w.approvals.length +
      (w.deposits?.length ?? 0) +
      (w.key_requests?.length ?? 0) +
      (w.host_requests?.length ?? 0)

export function Waiting({
  w,
  depositCard,
  approvalCard,
  give,
  review,
}: {
  w: Workspace
  depositCard: (d: DepositView) => ReactNode
  approvalCard: (a: Approval) => ReactNode
  give: (request: string) => void
  review: () => void
}) {
  if (!waitingCount(w)) return null
  return (
    <section className="authentication pinned" aria-labelledby="waiting-heading">
      <h2 id="waiting-heading">Waiting for you</h2>
      {w.requests.map((r) => (
        <article key={r.id} id={requestAnchor(r.id)}>
          <div className="grow">
            <strong>{r.label} asks for access</strong>
            <small>
              From {r.host} · request {r.id}
            </small>
          </div>
          {btn('Give ' + r.label + ' access', () => give(r.id))}
        </article>
      ))}
      {(w.host_requests ?? []).map((h) => (
        <article key={h.id}>
          <div className="grow">
            <strong>{h.label} is asking to connect again</strong>
            <small>It was removed from this workspace</small>
          </div>
          <a className="button" href={'/computers/approve/' + h.id}>
            Review
          </a>
        </article>
      ))}
      {(w.deposits ?? []).map(depositCard)}
      {w.approvals.map(approvalCard)}
      {(w.key_requests?.length ?? 0) > 0 && (
        <article>
          <div className="grow">
            <strong>Key requests waiting: {w.key_requests?.length}</strong>
            <small>An agent asks to use a key</small>
          </div>
          {btn('Review approvals', review)}
        </article>
      )}
    </section>
  )
}

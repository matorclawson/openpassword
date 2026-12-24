// Approvals: everything that waits for the owner's yes or no.
import type { ReactNode } from 'react'
import { ShieldCheck } from 'lucide-react'
import type { DepositView } from '../../server/deposits'
import { describeAction } from '../action-words'
import { request } from '../console/api'
import type { Approval, Workspace } from '../console/types'
import { KeyAccess } from '../key-access'

export function Approvals({
  w,
  linked,
  given,
  busy,
  work,
  load,
  includes,
  depositCard,
  approvalCard,
}: {
  w: Workspace
  linked: string
  given: string
  busy: boolean
  work: (f: () => Promise<void>) => Promise<void>
  load: () => Promise<Workspace>
  includes: (...values: string[]) => boolean
  depositCard: (d: DepositView) => ReactNode
  approvalCard: (a: Approval) => ReactNode
}) {
  return (
    <>
      {linked &&
        !given &&
        !w.approvals.some((a) => a.id === linked) && (
          <p role="status">
            That request is not waiting here. It may have been decided or have expired, or
            it may belong to another workspace or to a connection your account cannot
            approve: check which workspace you are in. Anything waiting here is below.
          </p>
        )}
      {w.role === 'owner' && (
        <KeyAccess busy={busy} request={request} work={work} reload={load} />
      )}
      {(w.host_requests ?? []).map((h) => (
          <article key={h.id}>
            <div className="grow">
              <strong>{h.label} is asking to connect again</strong>
              <small>
                <span className="pill warn">Pending</span> It was removed from this
                workspace. Compare the code <code>{h.code}</code> with its terminal.
              </small>
            </div>
            <a className="button" href={'/computers/approve/' + h.id}>
              Review
            </a>
          </article>
        ))}
      {(w.deposits ?? []).map(depositCard)}
      {(w.approvals.length || w.deposits?.length ? (
          w.approvals
            .filter((a) => a.id === linked || includes(a.op, a.id, describeAction(a.op)))
            .sort((a, b) => Number(b.id === linked) - Number(a.id === linked))
            .map(approvalCard)
        ) : w.key_requests?.length || w.host_requests?.length ? null : (
          <div className="empty">
            <ShieldCheck />
            <h3>No pending requests</h3>
            <p>Provider writes appear here before execution.</p>
          </div>
        ))}
    </>
  )
}

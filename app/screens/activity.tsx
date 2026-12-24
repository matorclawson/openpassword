// Activity: what waits for the owner, then what happened.
import type { ReactNode } from 'react'
import type { DepositView } from '../../server/deposits'
import { ActivityFeed } from '../activity-feed'
import type { describeActivityId } from '../activity-names'
import { actionButton as btn } from '../console/parts'
import { Waiting } from './waiting'
import type { Approval, Workspace } from '../console/types'

export function ActivityScreen({
  w,
  q,
  describe,
  load,
  depositCard,
  approvalCard,
  canNotify,
  notify,
  give,
  review,
}: {
  w: Workspace
  q: string
  describe: (id: string) => ReturnType<typeof describeActivityId>
  load: () => Promise<Workspace>
  depositCard: (d: DepositView) => ReactNode
  approvalCard: (a: Approval) => ReactNode
  canNotify: boolean
  notify: () => void
  give: (request: string) => void
  review: () => void
}) {
  return (
    <>
      {/* Offered with nothing waiting too, so the first arrival can already be announced. */}
      {w.role !== 'viewer' && canNotify && (
        <p>{btn('Notify me when something new waits', notify)}</p>
      )}
      <Waiting {...{ w, depositCard, approvalCard, give, review }} />
      <ActivityFeed
          key={w.tenant}
          query={q}
          describe={describe}
        onNew={() => void load().catch(() => {})}
      />
    </>
  )
}

// Activity: what happened. What waits for an answer is one line here and is decided on Approvals.
import { ActivityFeed } from '../activity-feed'
import type { describeActivityId } from '../activity-names'
import { actionButton as btn } from '../console/parts'
import { waitingCount } from './waiting'
import type { Workspace } from '../console/types'

export function ActivityScreen({
  w,
  q,
  describe,
  load,
  canNotify,
  notify,
}: {
  w: Workspace
  q: string
  describe: (id: string) => ReturnType<typeof describeActivityId>
  load: () => Promise<Workspace>
  canNotify: boolean
  notify: () => void
}) {
  const waiting = waitingCount(w)
  return (
    <>
      {waiting > 0 && (
        <p className="waitingLine">
          <a href="/approvals">
            {waiting === 1 ? '1 request waits' : waiting + ' requests wait'} for your answer
          </a>
        </p>
      )}
      {/* Offered with nothing waiting too, so the first arrival can already be announced. */}
      {w.role !== 'viewer' && canNotify && (
        <p>{btn('Notify me when something new waits', notify)}</p>
      )}
      <ActivityFeed
        key={w.tenant}
        query={q}
        describe={describe}
        onNew={() => void load().catch(() => {})}
      />
    </>
  )
}

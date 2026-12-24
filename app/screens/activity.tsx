// Activity: what happened. What waits for an answer is one line here and is decided on Approvals.
import { ActivityFeed } from '../activity-feed'
import type { describeActivityId } from '../activity-names'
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
      {(waiting > 0 || (w.role !== 'viewer' && canNotify)) && (
        <div className="activityBar">
          {waiting > 0 && (
            <a className="waitingLine" href="/approvals">
              {waiting === 1 ? '1 request waits' : waiting + ' requests wait'} for your answer
            </a>
          )}
          {/* Offered with nothing waiting too, so the first arrival can already be announced. */}
          {w.role !== 'viewer' && canNotify && (
            <button type="button" className="quietLink" onClick={notify}>
              Notify me when something new waits
            </button>
          )}
        </div>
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

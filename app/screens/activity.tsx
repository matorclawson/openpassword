// Activity, the front page: what waits for an answer, decided here as on Approvals, then what happened.
import { ActivityFeed } from '../activity-feed'
import type { describeActivityId } from '../activity-names'
import { useConsole } from '../console/context'
import { Approvals } from './approvals'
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
  const { linked, given, busy, work, depositCard, approvalCard, give, said } = useConsole()
  return (
    <>
      {waiting > 0 && (
        <section className="waitingHere" aria-labelledby="waiting-here">
          <h2 id="waiting-here">Waiting for you</h2>
          {/* The search narrows what happened, never what waits. */}
          <Approvals
            {...{ w, linked, given, busy, work, load, depositCard, approvalCard, give, said }}
            includes={() => true}
          />
        </section>
      )}
      {/* Offered with nothing waiting too, so the first arrival can already be announced. */}
      {w.role !== 'viewer' && canNotify && (
        <div className="activityBar">
          <button type="button" className="quietLink" onClick={notify}>
            Notify me when something new waits
          </button>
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

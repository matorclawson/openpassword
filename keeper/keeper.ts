// The lease keeper's rules, independent of the platform. A keeper makes a fresh user for each lease the broker's signed
// list wants, removes it when the lease ends or leaves the list, enforces each end with a timer that needs no keeper, and
// reports what it did. It only calls out; the host is changed through a driver (driver.ts).
import type { KeyObject } from 'node:crypto'
import type { Held, HostDriver, Remaining } from './driver.ts'
import { records, type Adoption, type Lease, type Records, type Work } from './records.ts'
import { readSnapshot, userPattern, type Rejection, type Snapshot, type Wanted } from './snapshot.ts'

export const limits = {
  // Leases the host holds at once, creations pending at once, and unclean leases at which no new one is made.
  concurrent: 8,
  pending: 4,
  unclean: 3,
  longest: 4 * 3600,
  firstId: 45000,
  lastId: 49999,
  quotaBytes: 1024 ** 3,
  quotaInodes: 100000,
  volumeReserve: 2 * 1024 ** 3,
  rootFloor: 4 * 1024 ** 3,
  lockWaitMs: 60000,
  quiesceMs: 60000,
  scanGapMs: 1000,
  // A list that arrives longer than this after it was asked for is not acted on.
  transitMs: 120000,
}

export type ReportBody = {
  lease_id: string
  state: 'ready' | 'removed' | 'failed' | 'unclean' | 'enforced'
  counts: Record<string, number>
  end?: number
  reason?: 'host_restarted'
  // With a reason: the boot that removed the lease, for the broker's record.
  boot?: string
}
// Taken just before a list is asked for. `seen` goes to the broker with the request, so that a broker restored from an
// older copy moves its numbering past it; `sentAt` bounds when the list can have been issued.
export type Poll = { seen: number; sentAt: number }
export type Answer = { status: number; code?: string | null }
export type Applied =
  // `held`: known leases the list changed in a way not allowed, kept as recorded. `failed`: work to be tried again.
  | { accepted: true; sequence: number; held: string[]; failed: string[] }
  | { accepted: false; reason: Rejection | 'rules' | 'collision'; leases: string[] }

const ACTIVE: Lease['step'][] = ['creating', 'ready']
const HOLDING: Lease['step'][] = ['creating', 'ready', 'removing', 'unclean']
const zero: Remaining = { accounts: 0, processes: 0, files: 0, groups: 0, ids: 0 }
const verified = (r: Record<string, number>) => Object.keys(r).length > 0 && Object.values(r).every((n) => n === 0)

// What is left of a lease. For one this keeper has no identity for, the host is searched: everything in the range of
// lease identities that no recorded lease holds, and an account of its name. Nothing is inferred from a missing record.
async function unrecordedLeft(host: HostDriver, store: Records, user: string): Promise<Record<string, number>> {
  const held = (await store.leases()).flatMap((l) => (HOLDING.includes(l.step) && l.uid !== null ? [l.uid] : []))
  const left = { ...(await host.unrecorded(held)) }
  if (await host.accountExists(user)) left.accounts = Math.max(left.accounts, 1)
  return left
}
async function leftOf(host: HostDriver, store: Records, record: Lease): Promise<Record<string, number>> {
  return record.uid === null
    ? unrecordedLeft(host, store, record.user)
    : { ...(await host.remaining(record.user, record.uid)) }
}

// ---- Removal -------------------------------------------------------------------------------------------------------
// `removeLocked` requires the caller to hold the lease's lock and never takes it; `remove` is the entry for the timer
// and the command, and takes it once. Both can run again on a lease at any step.
export async function removeLocked(host: HostDriver, store: Records, held: Held, id: string): Promise<Lease | null> {
  if (!held.held || held.lease !== id) throw Error('The removal lock of this lease is not held')
  const record = await store.lease(id)
  if (!record || record.step === 'removed' || record.step === 'refused') return record
  const save = async (patch: Partial<Lease>) => {
    Object.assign(record, patch)
    await store.saveLease(record)
    await host.progress()
  }
  if (record.uid === null) {
    // Nothing was made by this keeper: an account of that name is not its to remove.
    const left = await leftOf(host, store, record)
    await save({ step: verified(left) ? 'removed' : 'unclean', counts: left })
    return record
  }
  if (record.step !== 'unclean') await save({ step: 'removing' })
  const uid = record.uid
  // 1. No new login: the principal file first, then the account.
  await host.removePrincipal(record.user)
  await host.lockAccount(record.user)
  // 2. and 3. End the sessions, and wait for two scans a second apart that find nothing.
  await host.killSessions(uid)
  let quiet = 0
  for (const start = host.now(); quiet < 2; ) {
    quiet = (await host.processCount(uid)) === 0 ? quiet + 1 : 0
    if (quiet >= 2) break
    if (host.now() - start >= limits.quiesceMs) break
    if (quiet === 0) await host.killSessions(uid)
    await host.sleep(limits.scanGapMs)
  }
  // 4. and 5. What the user left behind, then the user. An account that still has processes stays, locked.
  if (quiet >= 2) {
    await host.removeScheduledAndIpc(record.user, uid)
    await host.unmaskUserManager(uid)
    await host.deleteOwnedFiles(record.user, uid)
    await host.removeAccount(record.user, uid)
  }
  // 6. Verify. Only every count zero is removal; anything else is unclean, and the owner is told.
  const remaining = { ...(await host.remaining(record.user, uid)) }
  const gone = quiet >= 2 && verified(remaining)
  // The timers go before the removal is recorded as done: if either fails, the lease still reads as being removed and is
  // tried again.
  for (const timer of await host.armedTimers()) if (timer.lease === id) await host.stopTimer(id, timer.end)
  await save({ step: gone ? 'removed' : 'unclean', counts: remaining })
  return record
}
export async function remove(host: HostDriver, id: string): Promise<'busy' | Lease | null> {
  const held = await host.lock(id, limits.lockWaitMs)
  if (!held) return 'busy'
  try {
    return await removeLocked(host, records(host.files), held, id)
  } finally {
    await held.release()
  }
}
// For the listener's start check: leases whose end has passed and whose user is not verified gone.
export async function elapsedUnremoved(host: HostDriver) {
  const now = Math.floor(host.now() / 1000)
  return (await records(host.files).leases())
    .filter((l) => HOLDING.includes(l.step) && Math.min(l.enforcedEnd, l.requestedEnd ?? l.enforcedEnd) <= now)
    .map((l) => l.lease)
}

export function keeper(host: HostDriver, settings: { hostId: string; key: KeyObject }) {
  const store = records(host.files)
  const ignored: Record<string, number> = {}
  let reconciled = false,
    announced = false
  const seconds = () => Math.floor(host.now() / 1000)

  async function locked<T>(id: string, run: (held: Held) => Promise<T>) {
    const held = await host.lock(id, limits.lockWaitMs)
    if (!held) throw Error('The removal lock of ' + id + ' could not be had')
    try {
      return await run(held)
    } finally {
      await held.release()
    }
  }

  // Timers for one lease, brought to exactly one at `end`: the new one first, so there is never a gap.
  async function oneTimer(id: string, end: number) {
    const armed = (await host.armedTimers()).filter((t) => t.lease === id)
    if (!armed.some((t) => t.end === end)) await host.armTimer(id, end)
    for (const t of armed) if (t.end !== end) await host.stopTimer(id, t.end)
  }

  // ---- Creation ----------------------------------------------------------------------------------------------------
  async function admission(user: string): Promise<string | null> {
    const all = await store.leases(),
      holding = all.filter((l) => HOLDING.includes(l.step))
    if (all.filter((l) => l.step === 'unclean').length >= limits.unclean) return 'unclean leases'
    if (holding.length >= limits.concurrent) return 'too many leases'
    if (all.filter((l) => l.step === 'creating').length >= limits.pending) return 'too many pending'
    if (!(await host.storageBoundaryReady())) return 'no storage boundary'
    if ((holding.length + 1) * limits.quotaBytes > (await host.leaseVolumeBytes()) - limits.volumeReserve)
      return 'lease volume full'
    if ((await host.rootFreeBytes()) < limits.rootFloor) return 'root volume low'
    if (await host.accountExists(user)) return 'name collision'
    return null
  }
  // A refused lease is recorded without making anything. That nothing of it is on the host is measured, not assumed: if
  // anything is found, it is unclean and the owner reconciles it.
  async function refuse(w: Work, why: string) {
    const left = await unrecordedLeft(host, store, w.user)
    await store.saveLease({
      lease: w.lease,
      user: w.user,
      uid: null,
      enforcedEnd: w.local,
      requestedEnd: null,
      brokerEnd: w.end,
      toldEnd: w.end,
      restarted: false,
      firstSeen: seconds(),
      boot: await host.bootId(),
      step: verified(left) ? 'refused' : 'unclean',
      why,
      failed: true,
      counts: left,
      told: [],
    })
  }
  // Finishes a lease recorded as `creating`; every step can run again. Anything that fails removes what was made.
  async function finish(held: Held, record: Lease) {
    const uid = record.uid!
    try {
      // The timer first: from here the end is enforced even if nothing else follows.
      await oneTimer(record.lease, record.enforcedEnd)
      if (!(await host.maskUserManager(uid))) throw Error('user manager not blocked')
      await host.createAccount(record.user, uid)
      if (!(await host.setQuota(uid, limits.quotaBytes, limits.quotaInodes))) throw Error('quota not active')
      if (record.enforcedEnd <= seconds()) throw Error('ended while being made')
      record.step = 'ready'
      await store.saveLease(record)
      await host.writePrincipal(record.user)
    } catch (error) {
      if (error instanceof Interrupted) throw error
      record.failed = true
      record.why = (error as Error).message.slice(0, 100)
      await store.saveLease(record)
      await removeLocked(host, store, held, record.lease)
    }
  }
  async function create(w: Work) {
    await locked(w.lease, async (held) => {
      const existing = await store.lease(w.lease)
      if (existing) {
        if (existing.step === 'creating') await finish(held, existing)
        return
      }
      if (w.local <= seconds()) return refuse(w, 'ended before it was made')
      const why = await admission(w.user)
      if (why) return refuse(w, why)
      const uid = await store.nextId(limits.firstId)
      if (uid > limits.lastId) return refuse(w, 'identities exhausted')
      // The counter moves before the identity is used, so it is never handed out twice.
      await store.saveNextId(uid + 1)
      if (await host.idInUse(uid)) return refuse(w, 'identity in use')
      const record: Lease = {
        lease: w.lease,
        user: w.user,
        uid,
        enforcedEnd: w.local,
        requestedEnd: null,
        brokerEnd: w.end,
        toldEnd: w.end,
        restarted: false,
        firstSeen: seconds(),
        boot: await host.bootId(),
        step: 'creating',
        why: null,
        failed: false,
        counts: null,
        told: [],
      }
      await store.saveLease(record)
      await finish(held, record)
    })
  }

  // ---- Shortening ----------------------------------------------------------------------------------------------------
  // Enforces an earlier end already recorded as requested. One that has passed ends the lease at once, whether or not a
  // timer can be armed.
  async function enforce(held: Held, record: Lease) {
    const end = record.requestedEnd
    if (end === null) return
    if (end <= seconds()) {
      await removeLocked(host, store, held, record.lease)
      return
    }
    // The earlier timer is armed first, beside the old one: from here the earlier end holds without the keeper.
    await host.armTimer(record.lease, end)
    record.enforcedEnd = end
    record.requestedEnd = null
    await store.saveLease(record)
    await oneTimer(record.lease, end)
  }
  async function shorten(w: Work) {
    await locked(w.lease, async (held) => {
      const record = await store.lease(w.lease)
      if (!record || !ACTIVE.includes(record.step)) return
      if (w.end < record.brokerEnd) {
        record.brokerEnd = w.end
        record.requestedEnd = Math.min(w.local, record.requestedEnd ?? record.enforcedEnd)
        await store.saveLease(record)
      }
      await enforce(held, record)
    })
  }

  // ---- Cleanup the broker asks for ---------------------------------------------------------------------------------
  // A lease the broker still counts that this keeper has no record of: its list was lost, the keeper stopped before
  // recording it, or records were lost. A missing record proves nothing, so the host is searched; only if nothing at all
  // is unaccounted for is it reported removed, and otherwise it is unclean for the owner. Nothing is deleted.
  async function cleanup(w: Work) {
    await locked(w.lease, async () => {
      if (await store.lease(w.lease)) return
      const left = await unrecordedLeft(host, store, w.user),
        gone = verified(left)
      if (!(await host.accountExists(w.user))) await host.removePrincipal(w.user)
      await store.saveLease({
        lease: w.lease,
        user: w.user,
        uid: null,
        enforcedEnd: seconds(),
        requestedEnd: null,
        brokerEnd: 0,
        toldEnd: 0,
        restarted: false,
        firstSeen: seconds(),
        boot: await host.bootId(),
        step: gone ? 'removed' : 'unclean',
        why: gone ? 'never made' : 'something is unaccounted for',
        failed: false,
        counts: left,
        told: [],
      })
    })
  }
  // The broker still counts a lease this keeper reported removed (it lost the report, or was restored): say it again.
  async function retell(w: Work) {
    await locked(w.lease, async () => {
      const record = await store.lease(w.lease)
      if (!record) return
      record.told = record.told.filter((t) => t !== 'removed')
      await store.saveLease(record)
    })
  }

  // One item that fails stays to be done and does not stop the others; its lease's record says where it stands, so a
  // later list plans it again.
  async function carryOut(state: Adoption) {
    const failed: string[] = []
    for (const w of state.work) {
      if (w.done) continue
      try {
        if (w.action === 'create') await create(w)
        else if (w.action === 'shorten') await shorten(w)
        else if (w.action === 'cleanup') await cleanup(w)
        else if (w.action === 'retell') await retell(w)
        else await locked(w.lease, (held) => removeLocked(host, store, held, w.lease))
      } catch (error) {
        if (error instanceof Interrupted) throw error
        failed.push(w.lease)
        continue
      }
      w.done = true
      await store.saveAdoption(state)
      await host.progress()
    }
    return failed
  }

  // ---- Restart and boot ------------------------------------------------------------------------------------------
  async function reconcile(id: string) {
    await locked(id, async (held) => {
      const record = await store.lease(id)
      if (!record || !HOLDING.includes(record.step)) return
      // A boot ends every lease: what was made before it is removed.
      if (record.boot !== (await host.bootId())) {
        record.restarted = true
        if (record.step !== 'unclean') record.why = 'the host restarted'
        await store.saveLease(record)
        if (record.step !== 'unclean') await removeLocked(host, store, held, id)
        return
      }
      if (record.step === 'unclean') return
      // The earliest deadline ever armed or adopted holds, and is recorded before any timer is touched.
      const armed = (await host.armedTimers()).filter((t) => t.lease === id).map((t) => t.end)
      const effective = Math.min(record.enforcedEnd, record.requestedEnd ?? record.enforcedEnd, ...armed)
      if (effective < record.enforcedEnd || record.requestedEnd !== null) {
        record.enforcedEnd = effective
        record.requestedEnd = null
        await store.saveLease(record)
      }
      if (record.step === 'removing' || effective <= seconds()) {
        await removeLocked(host, store, held, id)
        return
      }
      await oneTimer(id, effective)
      if (record.step === 'creating') await finish(held, record)
      else await host.writePrincipal(record.user)
    })
  }
  async function start() {
    const all = await store.leases()
    // One lease at a time, and one lock at a time.
    for (const record of all) await reconcile(record.lease)
    const known = new Set((await store.leases()).filter((l) => HOLDING.includes(l.step)).map((l) => l.lease))
    for (const timer of await host.armedTimers()) if (!known.has(timer.lease)) await host.stopTimer(timer.lease, timer.end)
    // Work of the adopted list that was not finished is finished before another list is read.
    await carryOut(await store.adoption())
    reconciled = true
  }

  // ---- Adoption ------------------------------------------------------------------------------------------------------
  // An end on this host's clock. The list was issued no earlier than it was asked for, so the time the broker allowed
  // from its issue, counted from the asking, never runs past the broker's end: a clock behind or ahead, and any delay on
  // the way, can only end a lease early (to the second). It is never later than the broker's own figure either.
  const localEnd = (end: number, issued: number, askedAt: number) => Math.min(end, askedAt + (end - issued))

  // The whole list is checked before any of it is acted on; a wrong new lease refuses all of it. A change to a lease
  // already recorded that is not allowed (a later end, another name) is refused for that lease alone: it is held as
  // recorded and the rest is read, so that it cannot keep removals waiting.
  async function check(snapshot: Snapshot) {
    const all = await store.leases(),
      byId = new Map(all.map((l) => [l.lease, l])),
      byUser = new Map(all.map((l) => [l.user, l.lease]))
    const bad: { lease: string; reason: 'rules' | 'collision' }[] = [],
      held: string[] = []
    for (const entry of snapshot.wanted) {
      const known = byId.get(entry.lease)
      if (known) {
        if (known.user !== entry.user || entry.end > known.brokerEnd) held.push(entry.lease)
        continue
      }
      // The longest end is measured from the broker's own issue time, which is what the broker measured it from.
      if (!userPattern.test(entry.user) || entry.end > snapshot.issued + limits.longest || byUser.has(entry.user))
        bad.push({ lease: entry.lease, reason: 'rules' })
      else if (await host.accountExists(entry.user)) bad.push({ lease: entry.lease, reason: 'collision' })
    }
    return { bad, held }
  }
  // What is to be done follows from the new list and the records, so that anything left unfinished is planned again.
  function plan(snapshot: Snapshot, all: Lease[], askedAt: number): Work[] {
    const byId = new Map(all.map((l) => [l.lease, l])),
      listed = new Set(snapshot.wanted.map((w) => w.lease)),
      out: Work[] = []
    const item = (action: Work['action'], lease: string, user: string, end: number, local: number) =>
      out.push({ action, lease, user, end, local, done: false })
    // Removals first: they free places for what is to be made.
    for (const l of all)
      if (l.step === 'removing' || (ACTIVE.includes(l.step) && !listed.has(l.lease)))
        item('remove', l.lease, l.user, l.brokerEnd, l.enforcedEnd)
    for (const w of snapshot.wanted) {
      const known = byId.get(w.lease),
        local = localEnd(w.end, snapshot.issued, askedAt)
      // A lease already removed or refused is never made again, whatever the list says.
      if (!known) item('create', w.lease, w.user, w.end, local)
      else if (ACTIVE.includes(known.step) && known.user === w.user) {
        if (known.step === 'creating') item('create', w.lease, w.user, known.brokerEnd, known.enforcedEnd)
        if (w.end < known.brokerEnd) item('shorten', w.lease, w.user, w.end, local)
        else if (known.requestedEnd !== null) item('shorten', w.lease, w.user, known.brokerEnd, known.requestedEnd)
      }
    }
    for (const c of snapshot.cleanup) {
      const known = byId.get(c.lease)
      if (!known) item('cleanup', c.lease, c.user, 0, 0)
      else if (ACTIVE.includes(known.step)) item('remove', c.lease, c.user, known.brokerEnd, known.enforcedEnd)
      else if ((known.step === 'removed' || known.step === 'refused') && known.told.includes('removed'))
        item('retell', c.lease, c.user, known.brokerEnd, known.enforcedEnd)
    }
    return out
  }
  async function apply(envelope: unknown, sent: Poll): Promise<Applied> {
    if (!reconciled) throw Error('Reconcile before reading a list')
    const current = await store.adoption()
    const read = readSnapshot(envelope, { ...settings, host: settings.hostId, lastSequence: current.sequence, now: host.now() })
    const rejected = (reason: Rejection | 'rules' | 'collision', leases: string[]): Applied => {
      ignored[reason] = (ignored[reason] ?? 0) + 1
      return { accepted: false, reason, leases }
    }
    if (!read.ok) return rejected(read.reason, [])
    // How long ago it was asked for, by the clock that cannot be set: unknown or long ago, and nothing is acted on.
    const elapsed = host.monotonic() - sent.sentAt
    if (!(elapsed >= 0 && elapsed <= limits.transitMs)) return rejected('time', [])
    const askedAt = Math.floor((host.now() - elapsed) / 1000)
    const { bad, held } = await check(read.snapshot)
    if (bad.length) {
      // Nothing of the list is acted on. A new lease that is wrong is recorded as refused, so that the broker is told
      // it failed and that nothing was made of it, and drops it; the host is not touched. The next list is then read.
      for (const b of bad) {
        const entry = read.snapshot.wanted.find((w) => w.lease === b.lease)!
        if (!(await store.lease(b.lease)))
          await refuse(
            { action: 'create', ...entry, local: localEnd(entry.end, read.snapshot.issued, askedAt), done: true },
            b.reason === 'collision' ? 'name collision' : 'refused',
          )
      }
      return rejected(bad[0].reason, bad.map((b) => b.lease))
    }
    if (held.length) ignored.held = (ignored.held ?? 0) + held.length
    // The sequence, the wanted list and the work are one durable write; only then is anything done. The work is planned
    // from the records, so what an earlier list left unfinished is part of it and is not lost by replacing that list.
    const state: Adoption = {
      sequence: read.snapshot.sequence,
      wanted: read.snapshot.wanted,
      work: plan(read.snapshot, await store.leases(), askedAt),
    }
    await store.saveAdoption(state)
    const failed = await carryOut(state)
    if (!announced && !failed.length && (await host.isolationProbe())) {
      await host.ready()
      announced = true
    }
    return { accepted: true, sequence: state.sequence, held, failed }
  }

  // ---- Time ----------------------------------------------------------------------------------------------------------
  // The keeper also ends leases on its own clock; the timers do so without it. Unclean leases are looked at again, so
  // that a cleanup finished by hand can be reported.
  async function tick() {
    for (const record of await store.leases()) {
      try {
        // An end that was asked for counts as soon as it has passed, whether or not its timer could be armed.
        const due = ACTIVE.includes(record.step) && Math.min(record.enforcedEnd, record.requestedEnd ?? record.enforcedEnd) <= seconds()
        if (record.step === 'removing' || due)
          await locked(record.lease, (held) => removeLocked(host, store, held, record.lease))
        else if (ACTIVE.includes(record.step) && record.requestedEnd !== null)
          // An earlier end whose timer could not be armed is tried again at every turn.
          await locked(record.lease, async (held) => {
            const found = await store.lease(record.lease)
            if (found && ACTIVE.includes(found.step)) await enforce(held, found)
          })
        else if (record.step === 'unclean')
          await locked(record.lease, async () => {
            const found = await store.lease(record.lease)
            if (found?.step !== 'unclean') return
            const remaining = await leftOf(host, store, found)
            if (!verified(remaining)) return
            Object.assign(found, { step: 'removed', counts: remaining })
            await store.saveLease(found)
          })
      } catch (error) {
        if (error instanceof Interrupted) throw error
        // Tried again at the next turn.
      }
      await host.progress()
    }
  }

  // ---- Reports -------------------------------------------------------------------------------------------------------
  function owed(l: Lease): ReportBody['state'] | null {
    const told = (s: Lease['told'][number]) => l.told.includes(s)
    if (l.step === 'ready') {
      if (!told('ready')) return 'ready'
      return l.requestedEnd === null && l.brokerEnd !== l.toldEnd ? 'enforced' : null
    }
    if (l.failed && !told('failed') && (l.step === 'removed' || l.step === 'refused' || l.step === 'unclean'))
      return 'failed'
    if (l.step === 'unclean') return told('unclean') ? null : 'unclean'
    if (l.step === 'removed' || l.step === 'refused') return told('removed') ? null : 'removed'
    return null
  }
  // Counts accompany every report. A removal carries every count zero, and only when that was verified.
  const countsFor = (l: Lease, state: ReportBody['state']): Record<string, number> =>
    state === 'ready' ? { accounts: 1 } : (l.counts ?? { ...zero })
  async function report(send: (body: ReportBody) => Promise<Answer>) {
    for (const record of await store.leases()) {
      for (let state = owed(record); state; state = owed(record)) {
        const answer = await send({
          lease_id: record.lease,
          state,
          counts: state === 'enforced' ? {} : countsFor(record, state),
          ...(state === 'enforced' ? { end: record.brokerEnd } : {}),
          ...(state === 'removed' && record.restarted
            ? { reason: 'host_restarted' as const, boot: await host.bootId() }
            : {}),
        })
        // Taken; or refused in a way that will not change: the broker no longer expects this report. A refused removal
        // is asked again later: the broker holds a removal until the lease's end has passed.
        const settled =
          answer.status === 200 || answer.status === 404 || (answer.status === 409 && state !== 'removed')
        if (!settled) break
        await locked(record.lease, async () => {
          const found = await store.lease(record.lease)
          if (!found) return
          if (state === 'enforced') found.toldEnd = record.brokerEnd
          else if (!found.told.includes(state)) found.told.push(state)
          await store.saveLease(found)
          Object.assign(record, found)
        })
      }
    }
  }

  // One thing at a time: a list is never adopted while another is still being carried out.
  let queue: Promise<unknown> = Promise.resolve()
  const serial =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> => {
      const next = queue.then(() => fn(...args))
      queue = next.catch(() => {})
      return next
    }
  const begin = async (): Promise<Poll> => ({ seen: (await store.adoption()).sequence, sentAt: host.monotonic() })
  return {
    begin,
    start: serial(start),
    apply: serial(apply),
    tick: serial(tick),
    report: serial(report),
    ignored: () => ({ ...ignored }),
  }
}

// A driver may throw this to say that the process is going away: nothing is cleaned up on the way out (the fault tests
// stop the keeper with it).
export class Interrupted extends Error {}

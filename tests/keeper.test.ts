import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { elapsedUnremoved, Interrupted, limits, remove, removeLocked, type ReportBody } from '../keeper/keeper.ts'
import { records } from '../keeper/records.ts'
import { readSnapshot, pinnedKey, SEQUENCE_MAX } from '../keeper/snapshot.ts'
import { hostId, leaseId, userName, world } from './fixtures/keeper-host.ts'

const taken = async () => ({ status: 200 })
const collect = () => {
  const sent: ReportBody[] = []
  return { sent, send: async (b: ReportBody) => (sent.push(b), { status: 200 }) }
}
async function running(count = 1) {
  const w = world(),
    k = w.make()
  await k.start()
  const wanted = Array.from({ length: count }, (_, i) => w.want(i + 1))
  assert.equal((await k.apply(w.list(wanted))).accepted, true)
  return { w, k, wanted }
}
function made(w: ReturnType<typeof world>, n: number, end: number) {
  const record = w.record(n)
  assert.equal(record.step, 'ready')
  assert.equal(record.brokerEnd, end)
  bounded(w, record.until, end)
  assert.equal(w.accounts.get(userName(n)), record.uid)
  assert.equal(w.principals.has(userName(n)), true)
  assert.equal(w.masked.has(record.uid), true)
  assert.equal(w.quotas.has(record.uid), true)
  assert.deepEqual(w.timers().filter((t) => t.lease === leaseId(n)), [{ lease: leaseId(n), until: record.until }])
}
// A deadline on the monotonic clock comes no later than the broker's end, and no more than two seconds before it.
function bounded(w: ReturnType<typeof world>, until: number, end: number) {
  const latest = w.state.mono + end * 1000 - w.state.clock
  assert.ok(until <= latest && until > latest - 2000, until + ' ' + latest)
}
function gone(w: ReturnType<typeof world>, n: number) {
  const record = w.record(n)
  assert.equal(record.step, 'removed')
  assert.deepEqual(Object.values(record.counts), [0, 0, 0, 0, 0])
  assert.equal(w.accounts.has(userName(n)), false)
  assert.equal(w.principals.has(userName(n)), false)
  assert.deepEqual(w.timers().filter((t) => t.lease === leaseId(n)), [])
}

test('only a signed list for this host, newer than the last, on time and exactly encoded is read', () => {
  const w = world(),
    good = w.list([w.want(1)])
  const pair = generateKeyPairSync('ed25519')
  const key = pinnedKey(String(pair.publicKey.export({ format: 'jwk' }).x))
  const expect = (envelope: unknown, last = 0, now = w.state.clock) => {
    // The key of this world is the one that signed `good`; the fresh one never did.
    return readSnapshot(envelope, { key: w.key, host: hostId, lastSequence: last, now })
  }
  assert.equal(expect(good).ok, true)
  const why = (r: ReturnType<typeof expect>) => (r.ok ? 'ok' : r.reason)
  assert.equal(why(readSnapshot(good, { key, host: hostId, lastSequence: 0, now: w.state.clock })), 'signature')
  assert.equal(why(expect(good, good.sequence)), 'sequence')
  assert.equal(why(expect(good, 0, w.state.clock + 301000)), 'time')
  assert.equal(why(expect(good, 0, w.state.clock - 301000)), 'time')
  assert.equal(why(expect(w.list([], { host: '22222222-2222-4222-8222-222222222222' }))), 'host')
  assert.equal(why(expect({ ...good, extra: 1 })), 'envelope')
  // The number outside must be the number signed inside.
  assert.equal(why(expect({ ...good, sequence: good.sequence + 1 })), 'sequence')
  assert.equal(why(expect({ ...good, snapshot: good.snapshot + ' ' })), 'signature')
  // A signed text that is not the canonical form, has another key, or a wrong entry.
  const signed = (text: string, sequence = 5) => ({ sequence, snapshot: text, signature: w.sign(text) })
  const body = { cleanup: [] as unknown[], host: hostId, issued: w.seconds(), sequence: 5, v: 3, wanted: [] as unknown[] }
  assert.equal(why(expect(signed(JSON.stringify(body, null, 1)))), 'encoding')
  assert.equal(why(expect(signed(JSON.stringify({ ...body, other: 1 })))), 'encoding')
  const entries = (wanted: unknown[]) => signed(w.canonical({ ...body, wanted }))
  const entry = w.want(1)
  assert.equal(expect(entries([entry])).ok, true)
  for (const wrong of [
    [{ ...entry, user: 'root' }],
    [{ ...entry, user: 'op-ABCDEFGHIJKL' }],
    [{ ...entry, extra: true }],
    [{ ...entry, end: 0 }],
    [{ ...entry, lease: 'x' }],
    [w.want(2), w.want(1)],
    [entry, entry],
    [entry, { ...w.want(2), user: entry.user }],
  ])
    assert.equal(why(expect(entries(wrong))), 'entry', JSON.stringify(wrong))
  // The cleanup list follows the same rules, and names nothing the wanted list does.
  const cleaning = (cleanup: unknown[], wanted: unknown[] = []) => signed(w.canonical({ ...body, cleanup, wanted }))
  const other = { lease: leaseId(9), user: userName(9) }
  assert.equal(expect(cleaning([other])).ok, true)
  for (const wrong of [
    [{ ...other, end: 1 }],
    [{ ...other, user: 'root' }],
    [other, other],
    [{ lease: entry.lease, user: userName(9) }],
  ])
    assert.equal(why(expect(cleaning(wrong, [entry]))), 'entry', JSON.stringify(wrong))
})

test('an accepted list makes a user with its end enforced, and the keeper says it is ready', async () => {
  const { w, k, wanted } = await running()
  made(w, 1, wanted[0].end)
  assert.equal(w.record(1).uid, limits.firstId)
  assert.equal(w.state.readyCalls, 1)
  const b = collect()
  await k.report(b.send)
  assert.deepEqual(b.sent.map((x) => [x.state, x.counts]), [['ready', { accounts: 1 }]])
  await k.report(b.send)
  assert.equal(b.sent.length, 1)
})

test('the listener is not told it may start while a connection could not be isolated', async () => {
  const w = world(),
    k = w.make()
  w.state.isolated = false
  await k.start()
  await k.apply(w.list([w.want(1)]))
  assert.equal(w.state.readyCalls, 0)
  w.state.isolated = true
  await k.apply(w.list([w.want(1, w.record(1).brokerEnd)]))
  assert.equal(w.state.readyCalls, 1)
})

test('a lease that leaves the list is removed, and only a verified removal is reported', async () => {
  const { w, k } = await running()
  await k.apply(w.list([]))
  gone(w, 1)
  const b = collect()
  await k.report(b.send)
  assert.deepEqual(b.sent.map((x) => x.state), ['removed'])
  assert.equal(Object.values(b.sent[0].counts).every((n) => n === 0), true)
  assert.ok(Object.keys(b.sent[0].counts).length > 0)
})

test('a refused or stale list changes nothing and is counted; an empty signed one ends every lease', async () => {
  const { w, k, wanted } = await running()
  const stale = w.list([], { sequence: 1 })
  assert.equal((await k.apply(stale)).accepted, false)
  assert.equal((await k.apply({ ...w.list([]), signature: 'A'.repeat(86) })).accepted, false)
  made(w, 1, wanted[0].end)
  assert.deepEqual(k.ignored(), { sequence: 1, signature: 1 })
  assert.equal((await k.apply(w.list([]))).accepted, true)
  gone(w, 1)
})

test('a later end or another name for a known lease is refused for it alone; an end past four hours refuses the list', async () => {
  const { w, k, wanted } = await running()
  const [first] = wanted
  let n = 2
  for (const bad of [
    { ...first, end: first.end + 1 },
    { ...first, user: userName(7) },
  ]) {
    const applied = await k.apply(w.list([bad, w.want(n, first.end)]))
    assert.deepEqual([applied.accepted, applied.accepted ? applied.held : []], [true, [first.lease]])
    // The lease is held as recorded, and the rest of the list is carried out.
    made(w, 1, first.end)
    assert.equal(w.accounts.has(userName(n)), true)
    assert.equal(w.accounts.has(userName(7)), false)
    n++
  }
  const long = w.want(8, w.seconds() + limits.longest + 1)
  assert.equal((await k.apply(w.list([first, long]))).accepted, false)
  // The new lease that was wrong is recorded as refused: nothing was made, and the same list is accepted after.
  assert.equal(w.record(8).step, 'refused')
  assert.equal((await k.apply(w.list([first, long]))).accepted, true)
  assert.equal(w.accounts.has(userName(8)), false)
})

test('a name already on the host that is not the keeper\'s is a collision: nothing is touched, and it is reported', async () => {
  const { w, k, wanted } = await running()
  w.accounts.set(userName(2), 1000)
  const two = w.want(2)
  const applied = await k.apply(w.list([wanted[0], two]))
  assert.deepEqual([applied.accepted, applied.accepted ? '' : applied.reason], [false, 'collision'])
  assert.equal(w.accounts.get(userName(2)), 1000)
  const b = collect()
  await k.report(b.send)
  // An account of that name is there: it cannot be called gone, so it is left for the owner.
  assert.deepEqual(b.sent.filter((x) => x.lease_id === leaseId(2)).map((x) => x.state), ['failed', 'unclean'])
  // The refused lease is now known, so the same list is accepted without making it.
  assert.equal((await k.apply(w.list([wanted[0], two]))).accepted, true)
  assert.equal(w.accounts.get(userName(2)), 1000)
})

// Stop the keeper before its n-th change, for every n, then start another over what is left and give it the list again.
async function faults(prepare: () => Promise<{ w: ReturnType<typeof world>; act: (k: ReturnType<ReturnType<typeof world>['make']>) => Promise<unknown>; check: (w: ReturnType<typeof world>) => Promise<void> }>) {
  let n = 1
  for (; ; n++) {
    const { w, act, check } = await prepare()
    const first = w.make()
    await first.start()
    w.state.stopAt = w.state.changes + n
    let stopped = false
    try {
      await act(first)
    } catch (e) {
      if (!(e instanceof Interrupted)) throw e
      stopped = true
    }
    w.state.stopAt = 0
    if (!stopped) break
    await check(w)
  }
  assert.ok(n > 3, 'the keeper was stopped at several points')
}

test('a keeper stopped at any point of making a lease finishes it after restarting', async () => {
  await faults(async () => {
    const w = world(),
      one = w.want(1)
    return {
      w,
      act: (k) => k.apply(w.list([one])),
      check: async (w) => {
        const next = w.make()
        await next.start()
        assert.equal((await next.apply(w.list([one]))).accepted, true)
        made(w, 1, one.end)
        assert.equal(w.accounts.size, 1)
      },
    }
  })
})

test('a keeper stopped at any point of removing a lease finishes the removal after restarting', async () => {
  await faults(async () => {
    const w = world(),
      one = w.want(1),
      before = w.make()
    await before.start()
    await before.apply(w.list([one]))
    return {
      w,
      act: (k) => k.apply(w.list([])),
      check: async (w) => {
        const next = w.make()
        await next.start()
        await next.apply(w.list([]))
        gone(w, 1)
      },
    }
  })
})

test('a keeper stopped at any point of shortening holds the earlier end once its timer is armed', async () => {
  await faults(async () => {
    const w = world(),
      one = w.want(1),
      before = w.make()
    await before.start()
    await before.apply(w.list([one]))
    const earlier = { ...one, end: one.end - 1800 },
      original: number = w.record(1).until
    return {
      w,
      act: (k) => k.apply(w.list([earlier])),
      check: async (w) => {
        const armedEarlier = w.timers().some((t) => t.until < original)
        if (armedEarlier) {
          // The keeper never comes back: the timer alone ends the lease at the earlier time.
          w.advanceTo(earlier.end + 1)
          await w.fireTimers()
          gone(w, 1)
          return
        }
        const next = w.make()
        await next.start()
        await next.apply(w.list([earlier]))
        made(w, 1, earlier.end)
      },
    }
  })
})

test('a keeper stopped while shortening and restarted after the earlier end removes the lease completely', async () => {
  await faults(async () => {
    const w = world(),
      one = w.want(1),
      before = w.make()
    await before.start()
    await before.apply(w.list([one]))
    const earlier = { ...one, end: w.seconds() + 600 },
      original: number = w.record(1).until
    return {
      w,
      act: (k) => k.apply(w.list([earlier])),
      check: async (w) => {
        const armed = w.timers().some((t) => t.until < original) || w.record(1).brokerEnd === earlier.end
        const adopted = JSON.parse(w.files.get('adoption.json')!).wanted[0].end === earlier.end
        w.advanceTo(earlier.end + 1)
        const next = w.make()
        await next.start()
        if (armed || adopted) gone(w, 1)
        assert.deepEqual(await elapsedUnremoved(w.host), [])
      },
    }
  })
})

test('a lease that ended while the keeper was away is removed at restart, without the keeper blocking itself', async () => {
  const { w, wanted } = await running()
  w.advanceTo(wanted[0].end + 5)
  assert.deepEqual(await elapsedUnremoved(w.host), [leaseId(1)])
  await w.make().start()
  gone(w, 1)
})

test('the remover takes the lock once, waits its turn, and runs again without harm', async () => {
  const { w } = await running()
  const held = (await w.host.lock(leaseId(1), 0))!
  assert.equal(await remove(w.host, leaseId(1)), 'busy')
  await removeLocked(w.host, records(w.host.files), held, leaseId(1))
  gone(w, 1)
  await held.release()
  await assert.rejects(removeLocked(w.host, records(w.host.files), held, leaseId(1)))
  assert.notEqual(await remove(w.host, leaseId(1)), 'busy')
  gone(w, 1)
})

test('a restart of the host ends every lease, and an ended lease is never made again', async () => {
  const { w, wanted } = await running(2)
  w.reboot()
  const next = w.make()
  await next.start()
  gone(w, 1)
  gone(w, 2)
  assert.equal((await next.apply(w.list(wanted))).accepted, true)
  assert.equal(w.accounts.size, 0)
  // The broker holds a removal until the lease's end has passed: it is asked again, not given up.
  let asked = 0
  const refusing = async () => (asked++, { status: 409, code: 'ssh_lease_invalid' })
  await next.report(refusing)
  await next.report(refusing)
  assert.equal(asked, 4)
  await next.report(taken)
  asked = 0
  await next.report(refusing)
  assert.equal(asked, 0)
})

test('processes that will not end make the lease unclean; a cleanup finished by hand is then reported', async () => {
  const { w, k } = await running()
  w.state.stubborn.add(w.record(1).uid)
  await k.apply(w.list([]))
  assert.equal(w.record(1).step, 'unclean')
  assert.equal(w.accounts.has(userName(1)), true)
  assert.equal(w.principals.has(userName(1)), false)
  const b = collect()
  await k.report(b.send)
  assert.equal(b.sent.at(-1)!.state, 'unclean')
  assert.ok(Object.values(b.sent.at(-1)!.counts).some((n) => n > 0))
  await k.tick()
  assert.equal(w.record(1).step, 'unclean')
  const uid = w.record(1).uid
  w.processes.set(uid, 0)
  w.accounts.delete(userName(1))
  w.owned.set(uid, 0)
  await k.tick()
  assert.equal(w.record(1).step, 'removed')
  await k.report(b.send)
  assert.equal(b.sent.at(-1)!.state, 'removed')
})

test('the host refuses what its limits do not allow, and says so', async () => {
  const cases: [string, (w: ReturnType<typeof world>) => void][] = [
    ['no storage boundary', (w) => void (w.state.boundary = false)],
    ['lease volume full', (w) => void (w.state.volume = 2 * 1024 ** 3)],
    ['root volume low', (w) => void (w.state.rootFree = 1024 ** 3)],
    ['identities exhausted', (w) => void w.files.set('identity.json', JSON.stringify({ next: limits.lastId + 1 }))],
  ]
  for (const [why, arrange] of cases) {
    const w = world(),
      k = w.make()
    await k.start()
    arrange(w)
    await k.apply(w.list([w.want(1)]))
    assert.equal(w.record(1).step, 'refused', why)
    assert.equal(w.record(1).why, why)
    assert.equal(w.accounts.size, 0, why)
    const b = collect()
    await k.report(b.send)
    assert.deepEqual(b.sent.map((x) => x.state), ['failed', 'removed'], why)
  }
  const { w, k, wanted } = await running(limits.concurrent)
  await k.apply(w.list([...wanted, w.want(20)]))
  assert.equal(w.record(20).why, 'too many leases')
})

test('an identity something else holds makes the refusal unclean: nothing is called gone that was not shown gone', async () => {
  const w = world(),
    k = w.make()
  await k.start()
  w.used.add(limits.firstId)
  await k.apply(w.list([w.want(1)]))
  assert.deepEqual([w.record(1).step, w.record(1).why], ['unclean', 'identity in use'])
  assert.equal(w.accounts.size, 0)
  const b = collect()
  await k.report(b.send)
  assert.deepEqual(b.sent.map((x) => x.state), ['failed', 'unclean'])
})

test('three unclean leases stop new ones', async () => {
  const { w, k } = await running(3)
  for (const n of [1, 2, 3]) w.state.stubborn.add(w.record(n).uid)
  await k.apply(w.list([]))
  await k.apply(w.list([w.want(4)]))
  assert.equal(w.record(4).why, 'unclean leases')
})

test('a lease whose quota cannot be shown active is removed and reported failed', async () => {
  const w = world(),
    k = w.make()
  await k.start()
  w.state.quota = false
  await k.apply(w.list([w.want(1)]))
  gone(w, 1)
  const b = collect()
  await k.report(b.send)
  assert.deepEqual(b.sent.map((x) => x.state), ['failed', 'removed'])
})

test('a lease the keeper never recorded, because the answer was lost, is verified absent and reported', async () => {
  const w = world(),
    k = w.make()
  await k.start()
  // The broker counts lease 1 and no longer wants it; this host never saw the list that named it.
  await k.apply(w.list([], { cleanup: [{ lease: leaseId(1), user: userName(1) }] }))
  assert.equal(w.record(1).step, 'removed')
  assert.equal(w.accounts.size, 0)
  const b = collect()
  await k.report(b.send)
  assert.deepEqual(b.sent.map((x) => [x.lease_id, x.state, Object.values(x.counts).every((c) => c === 0)]), [[leaseId(1), 'removed', true]])
  // The broker still counts it (the report was lost): it is said again.
  await k.apply(w.list([], { cleanup: [{ lease: leaseId(1), user: userName(1) }] }))
  await k.report(b.send)
  assert.equal(b.sent.length, 2)
  // An account of that name that the keeper did not make is not touched, and not called removed.
  w.accounts.set(userName(2), 1000)
  await k.apply(w.list([], { cleanup: [{ lease: leaseId(2), user: userName(2) }] }))
  assert.equal(w.record(2).step, 'unclean')
  assert.equal(w.accounts.get(userName(2)), 1000)
  await k.report(b.send)
  assert.equal(b.sent.at(-1)!.state, 'unclean')
  w.accounts.delete(userName(2))
  await k.tick()
  assert.equal(w.record(2).step, 'removed')
})

test('a removal after a restart says so, for a lease that was never issued as for one that was', async () => {
  const { w, k } = await running(2)
  await k.report(taken)
  w.reboot()
  const next = w.make()
  await next.start()
  const b = collect()
  await next.report(b.send)
  assert.deepEqual(b.sent.map((x) => [x.state, x.reason, x.boot]), [
    ['removed', 'host_restarted', 'boot-2'],
    ['removed', 'host_restarted', 'boot-2'],
  ])
})

test('a host clock behind or ahead of the broker by the allowed amount keeps a lease of the longest length', async () => {
  for (const skew of [-300, 0, 300]) {
    const w = world(),
      k = w.make()
    await k.start()
    const brokerNow = w.seconds() - skew,
      end = brokerNow + limits.longest
    const applied = await k.apply(w.list([{ ...w.want(1), end }], { issued: brokerNow }))
    assert.equal(applied.accepted, true, String(skew))
    const record = w.record(1)
    assert.equal(record.step, 'ready', String(skew))
    // Enforced no further ahead than the broker allowed from its issue, whatever the wall clocks say.
    const latest = w.state.mono + (end - brokerNow) * 1000
    assert.ok(record.until <= latest && record.until > latest - 2000, skew + ' ' + record.until)
    assert.equal(record.brokerEnd, end)
  }
})

test('a shorter end is enforced and then confirmed once, in the broker\'s terms', async () => {
  const { w, k, wanted } = await running()
  await k.report(taken)
  const earlier = { ...wanted[0], end: wanted[0].end - 600 }
  await k.apply(w.list([earlier]))
  made(w, 1, earlier.end)
  const b = collect()
  await k.report(b.send)
  await k.report(b.send)
  assert.deepEqual(b.sent, [{ lease_id: leaseId(1), state: 'enforced', counts: {}, end: earlier.end }])
})

test('after a broker is restored, newer lists are read again and live and overdue leases are dealt with', async () => {
  const w = world(),
    k = w.make()
  await k.start()
  const overdue = w.want(1, w.seconds() + 600),
    live = w.want(2)
  await k.apply(w.list([overdue, live]))
  // The restored broker's own counter is old, but its sequence follows the clock and so is past what was seen.
  w.state.sequence = 1
  w.advanceTo(overdue.end + 100)
  const applied = await k.apply(w.list([live], { cleanup: [{ lease: overdue.lease, user: overdue.user }] }))
  assert.equal(applied.accepted, true)
  gone(w, 1)
  made(w, 2, live.end)
})

test('a passing failure during removal is not lost when a newer list arrives in the same process', async () => {
  for (const fault of ['removeAccount', 'killSessions', 'removePrincipal', 'deleteOwnedFiles', 'stopTimer']) {
    const { w, k } = await running()
    w.state.fail.add(fault)
    const first = await k.apply(w.list([]))
    assert.equal(first.accepted, true, fault)
    const second = await k.apply(w.list([w.want(2)]))
    assert.equal(second.accepted, true, fault)
    gone(w, 1)
    assert.equal(w.record(2).step, 'ready', fault)
  }
})

test('a passing failure while making or shortening is taken up again', async () => {
  const w = world(),
    k = w.make()
  await k.start()
  w.state.fail.add('writePrincipal')
  const one = w.want(1)
  await k.apply(w.list([one]))
  // Making failed after the account was made: it was removed, and reported failed.
  assert.equal(w.record(1).step, 'removed')
  const two = w.want(2)
  await k.apply(w.list([two]))
  w.state.fail.add('armTimer')
  const earlier = { ...two, end: two.end - 600 }
  const failed = await k.apply(w.list([earlier]))
  assert.deepEqual(failed.accepted ? failed.failed : [], [two.lease])
  await k.apply(w.list([earlier]))
  made(w, 2, earlier.end)
})

test('a colliding new entry defers the list once; the removal in it is carried out on the next', async () => {
  const { w, k, wanted } = await running(2)
  w.accounts.set(userName(9), 1000)
  const list = () => [wanted[1], w.want(9, wanted[1].end)]
  const first = await k.apply(w.list(list()))
  assert.equal(first.accepted, false)
  made(w, 1, wanted[0].end)
  const second = await k.apply(w.list(list()))
  assert.equal(second.accepted, true)
  gone(w, 1)
  assert.equal(w.accounts.get(userName(9)), 1000)
})

test('a list delayed on the way to a host whose clock is behind or ahead still ends the lease by the broker\'s end', async () => {
  for (const skew of [-150, 0, 150]) {
    for (const delay of [0, 60, 120]) {
      const w = world(),
        k = w.make()
      await k.start()
      // `skew` is how far the broker is ahead of this host.
      const sent = await k.begin()
      const issued = w.seconds() + skew,
        end = issued + limits.longest
      w.state.clock += delay * 1000
      w.state.mono += delay * 1000
      const applied = await k.apply(w.list([{ ...w.want(1), end }], { issued }), sent)
      if (Math.abs(delay - skew) > 300) {
        assert.equal(applied.accepted, false)
        continue
      }
      assert.equal(applied.accepted, true, skew + ' ' + delay)
      // The list was issued no earlier than it was asked for, so this is no later than the broker's end, however long it
      // was on the way.
      assert.ok(w.record(1).until <= sent.sentAt + (end - issued) * 1000, skew + ' ' + delay)
    }
  }
})

test('a list asked for too long ago, or at an unknown time, is not acted on; setting the clock changes neither', async () => {
  const w = world(),
    k = w.make()
  await k.start()
  const late = await k.begin()
  w.state.mono += limits.transitMs + 1000
  assert.deepEqual(await k.apply(w.list([w.want(1)]), late), { accepted: false, reason: 'time', leases: [] })
  assert.equal((await k.apply(w.list([w.want(1)]), { seen: 0, sentAt: w.state.mono + 1, boot: 'boot-1' })).accepted, false)
  assert.equal(w.accounts.size, 0)
  const sent = await k.begin()
  w.state.mono += 10000
  w.state.clock -= 100000
  assert.equal((await k.apply(w.list([w.want(1)]), sent)).accepted, true)
  assert.equal((await k.begin()).seen > 0, true)
})

test('an earlier end whose timer could not be armed is retried and enforced without another list', async () => {
  for (const passed of [false, true]) {
    const { w, k, wanted } = await running()
    w.state.fail.add('armTimer')
    const earlier = { ...wanted[0], end: wanted[0].end - 1800 }
    const failed = await k.apply(w.list([earlier]))
    assert.deepEqual(failed.accepted ? failed.failed : [], [leaseId(1)])
    assert.equal(w.record(1).brokerEnd, earlier.end)
    assert.ok(w.record(1).requestedUntil < w.record(1).until)
    if (passed) {
      // The earlier end passes with no list and a timer that still cannot be armed: the keeper ends it itself.
      w.advanceTo(earlier.end + 1)
      w.state.fail.add('armTimer')
      await k.tick()
      gone(w, 1)
    } else {
      await k.tick()
      made(w, 1, earlier.end)
    }
  }
})

test('with records lost, whatever is left of a lease keeps it unclean; a missing record proves nothing', async () => {
  const { w, wanted } = await running()
  const uid = w.record(1).uid
  w.files.clear()
  // The account is gone, but something of the lease remains: processes, then files, then nothing.
  w.accounts.delete(userName(1))
  const k = w.make()
  await k.start()
  const asked = () => w.list([], { cleanup: [{ lease: wanted[0].lease, user: wanted[0].user }] })
  await k.apply(asked())
  assert.equal(w.record(1).step, 'unclean')
  w.processes.set(uid, 0)
  await k.tick()
  assert.equal(w.record(1).step, 'unclean')
  w.owned.set(uid, 0)
  await k.tick()
  assert.equal(w.record(1).step, 'removed')
  const b = collect()
  await k.report(b.send)
  assert.deepEqual(Object.keys(b.sent.at(-1)!.counts).sort(), ['accounts', 'files', 'groups', 'ids', 'processes'])
})

test('setting the wall clock back between working out a deadline and arming it lengthens nothing', async () => {
  const w = world(),
    k = w.make()
  await k.start()
  const asked = w.state.mono,
    real = w.state.clock,
    one = w.want(1),
    allowed = (one.end - w.seconds()) * 1000
  w.state.beforeArm = () => void (w.state.clock -= 3600000)
  await k.apply(w.list([one]))
  w.state.beforeArm = undefined
  assert.ok(w.record(1).until <= asked + allowed)
  // The clock is put right, so that the next list is on time; it is set back again while that one is carried out.
  w.state.clock = real
  // The same while an earlier end is being armed.
  const list = w.list([{ ...one, end: one.end - 1800 }], { issued: w.seconds() })
  const again = w.state.mono,
    left = (one.end - 1800 - w.seconds()) * 1000
  w.state.beforeArm = () => void (w.state.clock -= 3600000)
  await k.apply(list)
  w.state.beforeArm = undefined
  assert.ok(w.record(1).until <= again + left)
  // Time passes on the clock that cannot be set, and the timer ends the lease although the wall clock is hours behind.
  w.state.mono = w.record(1).until
  await w.fireTimers()
  gone(w, 1)
})

test('list numbers stay within what can be given back, and a new list key starts them again', async () => {
  const { w, k } = await running()
  const end = w.record(1).brokerEnd,
    one = () => w.want(1, end)
  assert.deepEqual(await k.apply(w.list([one()], { sequence: SEQUENCE_MAX + 1 })), { accepted: false, reason: 'sequence', leases: [] })
  assert.equal((await k.apply(w.list([one()], { sequence: SEQUENCE_MAX }))).accepted, true)
  assert.equal((await k.begin()).seen, SEQUENCE_MAX)
  w.rekey()
  const renewed = w.make()
  await renewed.start()
  // Nothing signed with the old key is read, and the count under the new one starts again.
  assert.equal((await renewed.begin()).seen, 0)
  assert.equal((await renewed.apply(w.list([one()], { sequence: 5 }))).accepted, true)
  assert.equal((await renewed.begin()).seen, 5)
  made(w, 1, end)
})

test('a report made again after another restart still names the boot that removed the lease', async () => {
  const { w } = await running()
  w.reboot()
  const second = w.make()
  await second.start()
  await second.report(async () => ({ status: 500 }))
  w.reboot()
  const third = w.make()
  await third.start()
  const b = collect()
  await third.report(b.send)
  assert.deepEqual(b.sent.map((x) => [x.state, x.reason, x.boot]), [['removed', 'host_restarted', 'boot-2']])
})

test('a count too large for a report is sent as the largest it carries', async () => {
  const { w, k } = await running()
  const uid = w.record(1).uid
  w.state.stubborn.add(uid)
  w.processes.set(uid, limits.count * 5)
  await k.apply(w.list([]))
  const b = collect()
  await k.report(b.send)
  assert.equal(b.sent.at(-1)!.counts.processes, limits.count)
})

test('a restart between adopting a list and recording a lease makes nothing from the old work', async () => {
  // Stop the keeper before its n-th change while it makes a lease, restart the host, and start again.
  for (let n = 1; ; n++) {
    const w = world(),
      first = w.make()
    await first.start()
    // The old boot has run for a long time: its deadlines would read far ahead in a new one.
    w.state.mono = 86400000
    const one = w.want(1),
      before = await first.begin()
    w.state.stopAt = w.state.changes + n
    let stopped = false
    try {
      await first.apply(w.list([one]))
    } catch (e) {
      if (!(e instanceof Interrupted)) throw e
      stopped = true
    }
    w.state.stopAt = 0
    if (!stopped) {
      assert.ok(n > 4)
      break
    }
    const adopted = w.files.has('adoption.json') ? JSON.parse(w.files.get('adoption.json')!).sequence : 0
    w.reboot()
    const next = w.make()
    await next.start()
    // Nothing is on the host, and no timer is armed from the old boot's figures.
    assert.equal(w.accounts.size, 0, String(n))
    assert.equal(w.principals.size, 0, String(n))
    assert.deepEqual(w.timers(), [], String(n))
    // The list number that was accepted is kept.
    assert.equal((await next.begin()).seen, adopted, String(n))
    // A list asked for before the restart is not acted on after it.
    assert.deepEqual(await next.apply(w.list([one]), before), { accepted: false, reason: 'time', leases: [] })
    // A lease the keeper never recorded may be made from a new list, with a deadline of this boot.
    const applied = await next.apply(w.list([one]))
    assert.equal(applied.accepted, true, String(n))
    if (w.accounts.size) made(w, 1, one.end)
    else assert.equal(w.record(1).step, 'removed', String(n))
  }
})

test('a record of an earlier boot is ended wherever it is met, whatever its deadline reads now', async () => {
  const { w, k } = await running()
  w.state.boot++
  w.state.mono = 0
  await k.tick()
  gone(w, 1)
  assert.equal(w.record(1).endedBoot, 'boot-2')
})

// Gate leases: each lease carries the quota the broker fixed for it.
const GiB = 1024 ** 3

test('each lease gets the quota its list entry gives, and a list asking for none or too much is not read', async () => {
  const w = world(),
    k = w.make()
  await k.start()
  await k.apply(w.list([w.want(1, w.seconds() + 3600, 12 * GiB, 1_500_000)]))
  const record = w.record(1)
  assert.equal(record.step, 'ready')
  assert.deepEqual([record.bytes, record.files], [12 * GiB, 1_500_000])
  assert.deepEqual(w.quotas.get(record.uid), { bytes: 12 * GiB, files: 1_500_000 })
  const key = w.key
  const read = (entry: object) => {
    const r = readSnapshot(w.list([entry as ReturnType<typeof w.want>]), { key, host: hostId, lastSequence: 0, now: w.state.clock })
    return r.ok ? 'ok' : r.reason
  }
  const entry = w.want(2)
  assert.equal(read(entry), 'ok')
  for (const wrong of [
    { ...entry, bytes: 0 },
    { ...entry, files: 0 },
    { ...entry, bytes: 64 * GiB + 1 },
    { ...entry, files: 10_000_001 },
    { lease: entry.lease, user: entry.user, end: entry.end },
  ])
    assert.equal(read(wrong), 'entry', JSON.stringify(wrong))
})

test('a changed quota for a known lease is held as recorded, like a later end', async () => {
  const { w, k, wanted } = await running()
  const applied = await k.apply(w.list([{ ...wanted[0], bytes: 2 * GiB }]))
  assert.equal(applied.accepted, true)
  assert.deepEqual(applied.accepted && applied.held, [leaseId(1)])
  assert.equal(w.record(1).bytes, GiB)
  assert.deepEqual(w.quotas.get(w.record(1).uid), { bytes: GiB, files: 100000 })
})

test('with quotas, the leases held keep their quotas on the lease volume; without them, the root floor rises by every quota', async () => {
  // 16 GiB volume less the 2 GiB reserve: one gate lease of 12 GiB fits, and a second of 4 GiB does not.
  const w = world(),
    k = w.make()
  await k.start()
  await k.apply(w.list([w.want(1, w.seconds() + 3600, 12 * GiB, 1_500_000)]))
  assert.equal(w.record(1).step, 'ready')
  await k.apply(w.list([w.want(1, w.seconds() + 3600, 12 * GiB, 1_500_000), w.want(2, w.seconds() + 3600, 4 * GiB, 100000)]))
  assert.deepEqual([w.record(2).step, w.record(2).why], ['refused', 'lease volume full'])
  // A host without per-user quotas (macOS): the 4 GiB floor plus this lease's quota must be free on the root volume.
  const m = world()
  Object.assign(m.host, { quotas: false })
  m.state.rootFree = 15 * GiB
  const mk = m.make()
  await mk.start()
  await mk.apply(m.list([m.want(1, m.seconds() + 3600, 12 * GiB, 1_500_000)]))
  assert.deepEqual([m.record(1).step, m.record(1).why], ['refused', 'root volume low'])
  await mk.apply(m.list([m.want(2, m.seconds() + 3600, 8 * GiB, 1_500_000)]))
  assert.equal(m.record(2).step, 'ready')
  assert.equal(m.quotas.size, 0)
  // A lease held there may still write up to its quota, so it keeps that room too: from 20 GiB free, one 12 GiB lease
  // is made and a second is refused, where counting only the new lease would let both write the floor away.
  const c = world()
  Object.assign(c.host, { quotas: false })
  c.state.rootFree = 20 * GiB
  const ck = c.make()
  await ck.start()
  const one = c.want(1, c.seconds() + 3600, 12 * GiB, 1_500_000)
  await ck.apply(c.list([one]))
  assert.equal(c.record(1).step, 'ready')
  await ck.apply(c.list([one, c.want(2, c.seconds() + 3600, 12 * GiB, 1_500_000)]))
  assert.deepEqual([c.record(2).step, c.record(2).why], ['refused', 'root volume low'])
  // Room for both quotas over the floor admits a second.
  c.state.rootFree = 28 * GiB
  await ck.apply(c.list([one, c.want(3, c.seconds() + 3600, 12 * GiB, 1_500_000)]))
  assert.equal(c.record(3).step, 'ready')
})

test('a lease recorded before quotas came with each lease keeps the former quota', async () => {
  const w = world(),
    k = w.make()
  await k.start()
  // A record as an earlier keeper wrote it: creating, with no quota fields; the list, also as before, names none.
  w.files.set('identity.json', JSON.stringify({ next: limits.firstId + 1 }))
  w.files.set(
    'leases/' + leaseId(1) + '.json',
    JSON.stringify({
      lease: leaseId(1),
      user: userName(1),
      uid: limits.firstId,
      until: w.state.mono + 3_000_000,
      requestedUntil: null,
      brokerEnd: w.seconds() + 3600,
      toldEnd: w.seconds() + 3600,
      restarted: false,
      endedBoot: null,
      firstSeen: w.seconds(),
      boot: 'boot-1',
      step: 'creating',
      why: null,
      failed: false,
      counts: null,
      told: [],
    }),
  )
  const again = w.make()
  await again.start()
  assert.equal(w.record(1).step, 'ready')
  assert.deepEqual(w.quotas.get(limits.firstId), { bytes: limits.quotaBytes, files: limits.quotaInodes })
})

test('a deploy target\u2019s lease joins its op-deploy host group, leaves it at removal, and is refused if the group is missing', async () => {
  const w = world(),
    k = w.make()
  await k.start()
  const deploy = { ...w.want(1), group: 'op-deploy-site' }
  await k.apply(w.list([deploy]))
  assert.equal(w.record(1).step, 'ready')
  assert.equal(w.record(1).group, 'op-deploy-site')
  assert.equal(w.joined.get(deploy.user), 'op-deploy-site')
  // The group is fixed for the lease's life, like its quota: a list that changes it is held as recorded.
  await k.apply(w.list([{ ...deploy, group: 'op-deploy-other' }]))
  assert.equal(w.record(1).group, 'op-deploy-site')
  await k.apply(w.list([]))
  assert.equal(w.joined.has(deploy.user), false)
  assert.equal(w.accounts.has(deploy.user), false)

  // A group the administrator never made: nothing is granted, and the lease fails.
  const missing = { ...w.want(2), group: 'op-deploy-nowhere' }
  await k.apply(w.list([missing]))
  assert.equal(w.record(2).failed, true)
  assert.match(String(w.record(2).why), /host group op-deploy-nowhere is missing/)
  assert.equal(w.accounts.has(missing.user), false)

  // The list itself takes only an op-deploy group.
  const read = (entry: object) => {
    const r = readSnapshot(w.list([entry as ReturnType<typeof w.want>]), { key: w.key, host: hostId, lastSequence: 0, now: w.state.clock })
    return r.ok ? 'ok' : r.reason
  }
  assert.equal(read({ ...w.want(3), group: 'op-deploy-site' }), 'ok')
  for (const group of ['wheel', 'sudo', 'admin', 'op-deploy-', 'op-deploy-Site', 7])
    assert.equal(read({ ...w.want(3), group }), 'entry', String(group))
})

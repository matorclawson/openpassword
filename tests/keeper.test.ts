import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { elapsedUnremoved, Interrupted, limits, remove, removeLocked, type ReportBody } from '../keeper/keeper.ts'
import { records } from '../keeper/records.ts'
import { readSnapshot, pinnedKey } from '../keeper/snapshot.ts'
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
  assert.equal(record.enforcedEnd, end)
  assert.equal(w.accounts.get(userName(n)), record.uid)
  assert.equal(w.principals.has(userName(n)), true)
  assert.equal(w.masked.has(record.uid), true)
  assert.equal(w.quotas.has(record.uid), true)
  assert.deepEqual(w.timers().filter((t) => t.lease === leaseId(n)), [{ lease: leaseId(n), end }])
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
  assert.equal(why(expect(good, 1)), 'sequence')
  assert.equal(why(expect(good, 0, w.state.clock + 301000)), 'time')
  assert.equal(why(expect(good, 0, w.state.clock - 301000)), 'time')
  assert.equal(why(expect(w.list([], { host: '22222222-2222-4222-8222-222222222222', sequence: 9 }))), 'host')
  assert.equal(why(expect({ ...good, extra: 1 })), 'envelope')
  // The number outside must be the number signed inside.
  assert.equal(why(expect({ ...good, sequence: good.sequence + 1 })), 'sequence')
  assert.equal(why(expect({ ...good, snapshot: good.snapshot + ' ' })), 'signature')
  // A signed text that is not the canonical form, has another key, or a wrong entry.
  const signed = (text: string, sequence = 5) => ({ sequence, snapshot: text, signature: w.sign(text) })
  const body = { host: hostId, issued: w.seconds(), sequence: 5, v: 1, wanted: [] as unknown[] }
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
  await k.apply(w.list([w.want(1, w.record(1).enforcedEnd)]))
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

test('a later end, another name or an end past four hours refuses the whole list', async () => {
  const { w, k, wanted } = await running()
  const [first] = wanted
  for (const bad of [
    { ...first, end: first.end + 1 },
    { ...first, user: userName(7) },
  ]) {
    const applied = await k.apply(w.list([bad, w.want(2)]))
    assert.equal(applied.accepted, false)
    made(w, 1, first.end)
    assert.equal(w.accounts.has(userName(2)), false)
  }
  const long = w.want(3, w.seconds() + limits.longest + 1)
  assert.equal((await k.apply(w.list([first, long]))).accepted, false)
  // The new lease that was wrong is recorded as refused: nothing was made, and the same list is accepted after.
  assert.equal(w.record(3).step, 'refused')
  assert.equal((await k.apply(w.list([first, long]))).accepted, true)
  assert.equal(w.accounts.has(userName(3)), false)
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
  assert.deepEqual(b.sent.filter((x) => x.lease_id === leaseId(2)).map((x) => x.state), ['failed', 'removed'])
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
    const earlier = { ...one, end: one.end - 1800 }
    return {
      w,
      act: (k) => k.apply(w.list([earlier])),
      check: async (w) => {
        const armedEarlier = w.timers().some((t) => t.end === earlier.end)
        if (armedEarlier) {
          // The keeper never comes back: the timer alone ends the lease at the earlier time.
          w.state.clock = (earlier.end + 1) * 1000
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
    const earlier = { ...one, end: w.seconds() + 600 }
    return {
      w,
      act: (k) => k.apply(w.list([earlier])),
      check: async (w) => {
        const armed = w.timers().some((t) => t.end === earlier.end) || w.record(1).requestedEnd === earlier.end || w.record(1).enforcedEnd === earlier.end
        const adopted = JSON.parse(w.files.get('adoption.json')!).wanted[0].end === earlier.end
        w.state.clock = (earlier.end + 1) * 1000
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
  w.state.clock = (wanted[0].end + 5) * 1000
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
    ['identity in use', (w) => void w.used.add(limits.firstId)],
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

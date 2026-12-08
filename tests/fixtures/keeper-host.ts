// A pretend host for the keeper's tests: it holds what a host would (files, accounts, timers, principal files, processes)
// across keeper "restarts", and can stop the keeper before any one change, as a kill would.
import { generateKeyPairSync, sign } from 'node:crypto'
import type { Held, HostDriver, Remaining } from '../../keeper/driver.ts'
import { Interrupted, keeper, remove, limits, type Poll } from '../../keeper/keeper.ts'
import { SNAPSHOT_CONTEXT, canonical, pinnedKey, type Cleanup, type Wanted } from '../../keeper/snapshot.ts'

export const hostId = '11111111-1111-4111-8111-111111111111'
export const leaseId = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const alphabet = 'abcdefghijklmnopqrstuvwxyz234567'
export const userName = (n: number) => 'op-' + 'aaaaaaaaaa' + alphabet[Math.floor(n / 32)] + alphabet[n % 32]

export function world() {
  let pair = generateKeyPairSync('ed25519')
  const pinned = () => pinnedKey(String(pair.publicKey.export({ format: 'jwk' }).x))
  let key = pinned()
  // The owner replaces the target's list key and pins the new one on the host.
  const rekey = () => {
    pair = generateKeyPairSync('ed25519')
    key = pinned()
  }
  const files = new Map<string, string>()
  const accounts = new Map<string, number>()
  // Deploy targets: the host groups the administrator made, and which group each lease user joined.
  const hostGroups = new Set<string>(['op-deploy-site'])
  const joined = new Map<string, string>()
  const principals = new Set<string>()
  const masked = new Set<number>()
  // Each lease user's quota as set: bytes and files.
  const quotas = new Map<number, { bytes: number; files: number }>()
  const processes = new Map<number, number>()
  const owned = new Map<number, number>()
  const used = new Set<number>()
  const held = new Set<string>()
  let timers: { lease: string; until: number }[] = []
  const state = {
    clock: Date.UTC(2026, 11, 2, 12, 0, 0),
    // Rises with time passing, whatever the clock is set to.
    mono: 0,
    boot: 1,
    // Changes made so far, and the one before which the keeper is stopped.
    changes: 0,
    stopAt: 0,
    stubborn: new Set<number>(),
    boundary: true,
    volume: 16 * 1024 ** 3,
    rootFree: 20 * 1024 ** 3,
    isolated: true,
    quota: true,
    readyCalls: 0,
    sequence: 0,
    // Run just before a timer is armed, to change the wall clock between a bound being worked out and used.
    beforeArm: undefined as undefined | (() => void),
    // Changes that fail once, by the name of the driver method, as a passing fault would.
    fail: new Set<string>(),
  }
  const change = (name = '') => {
    if (++state.changes === state.stopAt) throw new Interrupted()
    if (state.fail.delete(name)) throw Error('passing fault in ' + name)
  }
  const host: HostDriver = {
    files: {
      read: async (name) => files.get(name) ?? null,
      write: async (name, text) => {
        change()
        files.set(name, text)
      },
      list: async (directory) =>
        [...files.keys()].filter((k) => k.startsWith(directory + '/')).map((k) => k.slice(directory.length + 1)),
    },
    now: () => state.clock,
    monotonic: () => state.mono,
    bootId: async () => 'boot-' + state.boot,
    sleep: async (ms) => {
      state.clock += ms
      state.mono += ms
    },
    async lock(lease): Promise<Held | null> {
      if (held.has(lease)) return null
      held.add(lease)
      const h: Held = {
        lease,
        held: true,
        release: async () => {
          held.delete(lease)
          h.held = false
        },
      }
      return h
    },
    accountExists: async (user) => accounts.has(user),
    idInUse: async (id) => used.has(id) || [...accounts.values()].includes(id),
    maskUserManager: async (uid) => {
      change('maskUserManager')
      masked.add(uid)
      return true
    },
    unmaskUserManager: async (uid) => {
      change('unmaskUserManager')
      masked.delete(uid)
    },
    createAccount: async (user, uid, group) => {
      change('createAccount')
      if (group !== undefined && !hostGroups.has(group)) throw Error('host group ' + group + ' is missing')
      if (group !== undefined) joined.set(user, group)
      accounts.set(user, uid)
      processes.set(uid, 2)
      owned.set(uid, 3)
    },
    setQuota: async (uid, bytes, files) => {
      change('setQuota')
      if (state.quota) quotas.set(uid, { bytes, files })
      return state.quota
    },
    writePrincipal: async (user) => {
      change('writePrincipal')
      principals.add(user)
    },
    removePrincipal: async (user) => {
      change('removePrincipal')
      principals.delete(user)
    },
    armTimer: async (lease, until) => {
      state.beforeArm?.()
      change('armTimer')
      if (!timers.some((t) => t.lease === lease && t.until === until)) timers.push({ lease, until })
    },
    stopTimer: async (lease, until) => {
      change('stopTimer')
      timers = timers.filter((t) => !(t.lease === lease && t.until === until))
    },
    armedTimers: async () => timers.map((t) => ({ ...t })),
    lockAccount: async () => change(),
    killSessions: async (uid) => {
      change('killSessions')
      if (!state.stubborn.has(uid)) processes.set(uid, 0)
    },
    processCount: async (uid) => processes.get(uid) ?? 0,
    removeScheduledAndIpc: async () => change(),
    deleteOwnedFiles: async (_user, uid) => {
      change('deleteOwnedFiles')
      owned.set(uid, 0)
    },
    removeAccount: async (user, uid) => {
      change('removeAccount')
      accounts.delete(user)
      joined.delete(user)
      quotas.delete(uid)
    },
    remaining: async (user, uid): Promise<Remaining> => ({
      accounts: accounts.has(user) ? 1 : 0,
      processes: processes.get(uid) ?? 0,
      files: owned.get(uid) ?? 0,
      groups: 0,
      ids: 0,
    }),
    unrecorded: async (held): Promise<Remaining> => {
      const outside = (id: number) => id >= limits.firstId && id <= limits.lastId && !held.includes(id)
      const sum = (m: Map<number, number>) => [...m].reduce((n, [id, c]) => (outside(id) ? n + c : n), 0)
      return {
        accounts: [...accounts.values()].filter(outside).length,
        processes: sum(processes),
        files: sum(owned),
        groups: 0,
        ids: [...used].filter(outside).length,
      }
    },
    storageBoundaryReady: async () => state.boundary,
    leaseVolumeBytes: async () => state.volume,
    rootFreeBytes: async () => state.rootFree,
    isolationProbe: async () => state.isolated,
    ready: async () => void state.readyCalls++,
    progress: async () => {},
  }
  const seconds = () => Math.floor(state.clock / 1000)
  // The broker's side of the list: signed as server/ssh-broker.ts signs it.
  function list(
    wanted: Wanted[],
    options: { sequence?: number; issued?: number; host?: string; cleanup?: Cleanup[] } = {},
  ) {
    // The broker's sequence rises with its clock.
    const sequence = options.sequence ?? Math.max(state.sequence + 1, state.clock)
    state.sequence = Math.max(state.sequence, sequence)
    const sorted = [...wanted].sort((a, b) => (a.lease < b.lease ? -1 : 1))
    const cleanup = [...(options.cleanup ?? [])].sort((a, b) => (a.lease < b.lease ? -1 : 1))
    const snapshot = canonical({
      cleanup,
      host: options.host ?? hostId,
      issued: options.issued ?? seconds(),
      sequence,
      v: 3,
      wanted: sorted,
    })
    return {
      sequence,
      snapshot,
      signature: sign(null, Buffer.from(SNAPSHOT_CONTEXT + snapshot), pair.privateKey).toString('base64url'),
    }
  }
  // A lease of the quota the keeper used for every lease before the broker gave one per lease.
  const want = (n: number, end = seconds() + 3600, bytes = 1024 ** 3, files = 100000): Wanted => ({
    lease: leaseId(n),
    user: userName(n),
    end,
    bytes,
    files,
  })
  // A keeper whose lists, unless a test says when they were asked for, arrive at once.
  const make = () => {
    const k = keeper(host, { hostId, key })
    return {
      ...k,
      apply: (envelope: unknown, sent?: Poll) =>
        k.apply(envelope, sent ?? { seen: 0, sentAt: state.mono, boot: 'boot-' + state.boot }),
    }
  }
  // The timers that are due run the local remover, as they would without any keeper.
  async function fireTimers() {
    const saved = state.stopAt
    state.stopAt = 0
    for (const t of timers.filter((x) => x.until <= state.mono)) await remove(host, t.lease)
    state.stopAt = saved
  }
  function reboot() {
    state.boot++
    state.mono = 0
    timers = []
    principals.clear()
    masked.clear()
    processes.clear()
    held.clear()
  }
  return {
    host,
    get key() {
      return key
    },
    rekey,
    // Time passes, on both clocks, to a moment given in seconds.
    advanceTo: (at: number) => {
      const ms = at * 1000 - state.clock
      state.clock += ms
      state.mono += ms
    },
    canonical,
    sign: (text: string) => sign(null, Buffer.from(SNAPSHOT_CONTEXT + text), pair.privateKey).toString('base64url'),
    state,
    files,
    accounts,
    hostGroups,
    joined,
    principals,
    masked,
    quotas,
    processes,
    owned,
    used,
    timers: () => timers,
    list,
    want,
    make,
    seconds,
    fireTimers,
    reboot,
    record: (n: number) => {
      const text = files.get('leases/' + leaseId(n) + '.json')
      return text ? JSON.parse(text) : undefined
    },
    limits,
  }
}

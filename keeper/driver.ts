// Everything the keeper does to the host goes through this interface. The rules (what to make, what to remove, in which
// order, and what may be reported) are in keeper.ts and are the same on every platform; a driver only carries out one
// action, and every action that changes the host can be run again with the same result.

// A lock held on one lease. The remover that is given it must not take it again.
export type Held = { readonly lease: string; held: boolean; release(): Promise<void> }

// What is left of a lease after removal, by kind. Every count zero is the only verified removal.
export type Remaining = { accounts: number; processes: number; files: number; groups: number; ids: number }

export interface HostFiles {
  // The durable record directory. `write` replaces a file by write-to-temporary, fsync, rename and fsync of the
  // directory: a reader sees the old text or the new, never part of one.
  read(name: string): Promise<string | null>
  write(name: string, text: string): Promise<void>
  list(directory: string): Promise<string[]>
}

export interface HostDriver {
  // A platform without a facility says so here, and the keeper skips that step; a driver that has it never says false.
  // macOS has neither: no per-user quota (admission then rests on the free space floor of the root volume) and no
  // per-user service manager that outlives a session.
  readonly quotas?: false
  readonly userManager?: false
  files: HostFiles
  // Milliseconds since 1970; milliseconds that only ever rise within a boot, whatever the clock is set to, and keep
  // counting while the host is suspended; and the identity of the running boot (it changes at every boot, and is 1 to 64
  // letters, digits, `.`, `_` and `-`).
  now(): number
  monotonic(): number
  bootId(): Promise<string>
  sleep(ms: number): Promise<void>

  // The removal lock of one lease (an flock on a host). Waits at most `waitMs`; null when it could not be had.
  lock(lease: string, waitMs: number): Promise<Held | null>

  // Is there an account of this name, whoever made it?
  accountExists(user: string): Promise<boolean>
  // Is this identity used by any user, group, subordinate range or file owner?
  idInUse(id: number): Promise<boolean>
  // A per-instance block of the user's service manager, made before its first session; true when confirmed.
  maskUserManager(uid: number): Promise<boolean>
  unmaskUserManager(uid: number): Promise<void>
  // `group`: a deploy target's host group, which must already exist; the account joins it.
  createAccount(user: string, uid: number, group?: string): Promise<void>
  // The hard quota of the lease's project on the lease volume; true only when read back as active.
  setQuota(uid: number, bytes: number, inodes: number): Promise<boolean>

  // The file that admits logins for a user. Volatile: it does not survive a boot.
  writePrincipal(user: string): Promise<void>
  removePrincipal(user: string): Promise<void>

  // Timers that run the local remover without the keeper. They do not survive a boot, and `armedTimers` lists only the
  // running boot's. A deadline is a value of `monotonic()` of the running boot: the
  // timer fires when that clock reaches it (at once if it already has), however the wall clock is set, and the driver
  // works out the time left at the moment of arming, never from a figure computed before. One timer is named by lease and
  // deadline, so two can be armed for one lease while an earlier one replaces a later one.
  armTimer(lease: string, until: number): Promise<void>
  stopTimer(lease: string, until: number): Promise<void>
  armedTimers(): Promise<{ lease: string; until: number }[]>

  // Removal, in the order the keeper calls them.
  lockAccount(user: string): Promise<void>
  killSessions(uid: number): Promise<void>
  processCount(uid: number): Promise<number>
  removeScheduledAndIpc(user: string, uid: number): Promise<void>
  deleteOwnedFiles(user: string, uid: number): Promise<void>
  removeAccount(user: string, uid: number, group?: string): Promise<void>
  remaining(user: string, uid: number): Promise<Remaining>
  // Everything in the whole identity range of leases (accounts, processes, files on every local file system, groups,
  // subordinate ranges and other uses) that belongs to none of the identities given. Measured on the host, never from
  // records: it is the evidence that a lease this keeper has no record of left nothing behind.
  unrecorded(held: number[]): Promise<Remaining>

  // Host facts for admission.
  storageBoundaryReady(): Promise<boolean>
  leaseVolumeBytes(): Promise<number>
  rootFreeBytes(): Promise<number>
  // A disposable listener instance under the connection's own isolation settings; true only if isolated.
  isolationProbe(): Promise<boolean>

  // Told once: the listener may start. And called as work progresses, for a watchdog.
  ready(): Promise<void>
  progress(): Promise<void>
}

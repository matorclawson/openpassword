# Lease keeper

A program for a host that takes short-lived leases (see "Leased SSH access" in `contracts/v1/README.md`): it reads the
broker's signed list, makes a fresh user for each lease, removes it when the lease ends or leaves the list, enforces each
end with a timer that needs no keeper, and reports what it did. It only calls out.

## What is here

The rules, the same on every platform, with every action on the host behind one interface, and one driver per platform:

| file | holds |
| --- | --- |
| `snapshot.ts` | reading the signed list: signature, host, newer sequence, time within 300 s, exact encoding, every entry |
| `driver.ts` | the interface to the host: accounts, timers, principal files, processes, quota, listener readiness |
| `records.ts` | what is kept on disk: the adopted list and its work, the identity counter, one record for each lease |
| `keeper.ts` | adoption, creation, shortening, removal (`remove` / `removeLocked`), restart and boot, limits, reports |
| `run.ts` | the running keeper: signs each call with the host's enrolled key, polls, applies, ends what is due, reports |
| `posix.ts` | what both drivers share: records with whole-file replacement, the per-lease lock, principal files, the sshd probe |
| `linux.ts` | the Linux driver: shadow-utils accounts, systemd boot-clock timers and user-manager masks, user quotas |
| `macos.ts` | the macOS driver: Directory Services accounts, launchd timer jobs filed per boot, the continuous clock |
| `main.ts` | the entry: `run`, `remove LEASE` (Linux timers), `timer LEASE UNTIL` (macOS timers), `check` |

The host files are in `deploy/keeper/` (sshd `Match User op-*` block, systemd unit, launchd daemon) with the packet an
administrator runs as root (`deploy/keeper/README.md`). The agent's side is `openpassword ssh run` (`packages/cli/ssh.ts`).

`tests/keeper.test.ts` drives the rules over a pretend host (`tests/fixtures/keeper-host.ts`) and stops the keeper before
each change in turn; `tests/keeper-run.test.ts` runs the keeper against the real broker and host-proof check;
`tests/keeper-drivers.test.ts` checks the drivers' commands, recorded instead of run.

## Where macOS differs (rule changes)

- **No per-lease quota.** macOS has no per-user quota on APFS. The driver says so (`quotas: false`); the keeper then
  makes no quota and skips the lease-volume check, and admission rests on the root volume's free space: the 4 GiB floor
  plus the quota of the new lease and of every lease held, since each may still write up to its quota. What a held lease
  has written is counted again, so a busy host refuses early rather than late.
- **No user service manager to block.** An SSH login starts no per-user manager that outlives its sessions; the driver
  says so (`userManager: false`). At removal the user's launchd domain is booted out with its processes.
- **Searched places, not whole volumes.** Both drivers search the homes and the listed writable places (Linux: on the
  lease volume; macOS: temporary, per-user and shared directories, plus any the packet lists) so that a removal stays
  well inside the broker's 60-second poll window. A place a lease user can write that is not listed is not searched;
  the packet lists every world-writable directory on the host.
- **The clock.** Node does not read macOS's continuous clock, so it is read through the system perl
  (`CLOCK_MONOTONIC`, which keeps counting through sleep); timer jobs wait on the same clock in steps of 30 seconds.

## Moving to list version 3 (rollout and recovery)

The broker now signs list version 3, whose entries add each lease's quota (`bytes`, `files`), and this keeper reads only
version 3; a keeper from before reads only version 2. Each refuses the other's list whole, as `encoding`, and a refused
list changes nothing on the host. So the broker and its keepers move together:

1. Upgrade the broker, then every keeper host, in one window. A lease already made keeps its user and its armed timer,
   which needs no keeper, so it still ends on time.
2. Until a keeper runs the new version it acts on no list: it makes no new lease, removes none early and enforces no
   earlier end the owner sets. Those wait for the upgrade, or end at the end their timer was armed with.
3. On each host, run the packet's `keeper/main.ts check` (`deploy/keeper/README.md`), then see a new lease made there.

Recovery is the same move in either direction: if the broker goes back to a release that signs version 2, take its
keepers back too, or bring the broker forward again. Nothing on a host needs repair, because a refused list was never
acted on.

## Rules the code keeps

- A list that is malformed, unsigned, for another host, old or badly timed is refused whole. A wrong new lease also
  refuses the list once; it is recorded as refused (nothing is made of it) and reported, so the next list is read.
- **Accepted departure from the whole-list rule:** a well-formed, authentic list that changes a known lease in a way
  not allowed (a later end, another name) does not refuse the rest. That lease alone is held as recorded, with its user
  and its end unchanged, and the other entries, removals included, are carried out.
- The accepted sequence, the wanted list and the work list are one durable write, made before any work; a lease record is
  written before the host is changed for it, and changed only under that lease's lock. One list is dealt with at a time.
  Work that fails stays recorded, does not stop other work, and is planned again by the next list or the next turn.
- A timer is armed before an account is made. An earlier end arms its timer beside the old one before anything else, and
  is confirmed to the broker once enforced.
- Every deadline the host enforces is a value of the monotonic clock of the running boot: the moment the list was asked
  for (`begin`) plus the time the broker allowed from its issue, less a second. It stays that through planning, records,
  work and arming; the wall clock enters none of it, so setting it, at any moment, and delay on the way lengthen nothing.
  A list that took longer than 120 s, or whose asking time is unknown, is not acted on. The wall clock is used only to
  refuse a list whose issue time is more than 300 s from it. Both drivers' clocks keep counting through suspension, and
  so do their timers: on Linux the timer is armed with `WakeSystem=yes`, which puts it on that same clock (and wakes a
  sleeping host to end the lease), and relative to now (`--on-active`), so a suspend before it was armed delays nothing; macOS timer jobs wait on the continuous clock.
- A boot ends every lease, so no deadline is ever compared across boots. Everything durable that holds a monotonic value
  holds its boot beside it: a lease record, which is ended if met in another boot (at start, on a turn, or by work on
  it), and the adopted list's work, whose creations and shortenings are dropped in another boot while the accepted list
  number is kept. A request token (`begin`) carries its boot too, and a list asked for before a boot is not acted on.
  A lease that was never recorded before the boot may be made from a new list, with a deadline of the new boot.
- The number of the list last taken goes to the broker with each request, so a restored broker numbers past it. Numbers
  are at most 2^52. A count belongs to the pinned key: after the owner replaces it, the count starts again.
- Restart: the earliest deadline armed or recorded holds; a lease that has ended is removed completely. A boot ends all
  leases, which are reported removed because of the restart, naming the boot that removed them however often it is sent; an ended lease is never made again.
- A lease this keeper has no record of (asked to be cleaned up, or refused) is reported removed only after the host
  shows no account of its name and nothing at all in the lease identity range that no record holds. Otherwise it is
  unclean for the owner, and nothing is deleted. A missing record is never taken as proof.
- Removal is verified: only every count zero is reported `removed`. Otherwise the lease is `unclean`. At each turn, once
  an unclean lease this keeper made has no processes left, the keeper runs its removal again (the files, then the
  account); while processes remain it only measures. It reports `removed` once nothing remains. An unclean lease it did
  not make (no identity recorded) is only measured: what is left there is for the owner. An owner who wants to inspect an
  unclean lease this keeper made must do it before its processes end: the next turn deletes the leftovers.
- Limits: 8 leases at once, 4 being made, no new one with 3 unclean; identities 45000 to 49999, never reused; each
  lease's hard quota as its list entry gives it (`bytes`, `files`; a gate target's default is 12 GiB and 1,500,000 files,
  any other 1 GiB and 100,000), the quotas of the leases held summing to no more than the lease volume less 2 GiB; 4 GiB
  free on the root volume (on macOS, plus the new lease's quota). A lease's quota is fixed: a list that changes it for a
  known lease is held for that lease, as a later end is. A record from before per-lease quotas keeps 1 GiB and 100,000.

## Still open

- With records lost, what a lost lease left cannot be told from what any other lost lease left, so every such lease stays
  unclean until the owner has cleared the range by hand.
- The drivers are tested against recorded commands and the sshd block against a real sshd; neither has yet made a user
  on a real host. The canary in the packet is the first.
- The gate quota (12 GiB, 1,500,000 files) is an estimate; the canary's measured peak of a
  real gate sets the final numbers on the target.

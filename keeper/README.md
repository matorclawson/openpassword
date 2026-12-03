# Lease keeper (first part)

A program for a host that takes short-lived leases (see "Leased SSH access" in `contracts/v1/README.md`): it reads the
broker's signed list, makes a fresh user for each lease, removes it when the lease ends or leaves the list, enforces each
end with a timer that needs no keeper, and reports what it did. It only calls out.

## What is here

Only the platform-neutral rules, in TypeScript, with every action on the host behind one interface:

| file | holds |
| --- | --- |
| `snapshot.ts` | reading the signed list: signature, host, newer sequence, time within 300 s, exact encoding, every entry |
| `driver.ts` | the interface to the host: accounts, timers, principal files, processes, quota, listener readiness |
| `records.ts` | what is kept on disk: the adopted list and its work, the identity counter, one record for each lease |
| `keeper.ts` | adoption, creation, shortening, removal (`remove` / `removeLocked`), restart and boot, limits, reports |

`tests/keeper.test.ts` drives these over a pretend host (`tests/fixtures/keeper-host.ts`) and stops the keeper before each
change in turn.

## What is not here

None of this runs on a host yet. There is **no** real driver (no accounts, timers, quota or process scan), no systemd
units or listener, no admission program for a connection, no network client for the broker's `poll` and `report`, no
installation checks (the whole identity range empty before first use; no other place a lease user can write), no client
command and no console. A driver must provide every method of `driver.ts` with the guarantees written there.

## Rules the code keeps

- A list is accepted whole or not at all for new leases: a wrong new lease refuses the list once, is recorded as refused
  (nothing is made of it) and reported, so the next list is read. A change to a known lease that is not allowed (a later
  end, another name) is refused for that lease alone; it is held as recorded and the rest is read.
- The accepted sequence, the wanted list and the work list are one durable write, made before any work; a lease record is
  written before the host is changed for it, and changed only under that lease's lock. One list is dealt with at a time.
  Work that fails stays recorded, does not stop other work, and is planned again by the next list or the next turn.
- A timer is armed before an account is made. An earlier end arms its timer beside the old one before anything else, and
  is confirmed to the broker once enforced.
- Ends on this host's clock are never later than the broker's, nor further from now than the broker allowed from the
  time it issued the list, so a clock behind or ahead can only end a lease early. The longest lease is measured from the
  broker's issue time.
- Restart: the earliest deadline armed or recorded holds; a lease that has ended is removed completely. A boot ends all
  leases, which are reported removed because of the restart; an ended lease is never made again.
- A lease the broker asks to be cleaned up and this keeper never recorded is reported removed after checking no account
  of its name exists; an account of that name is not touched and is reported unclean.
- Removal is verified: only every count zero is reported `removed`. Otherwise the lease is `unclean`; the keeper looks
  again and reports `removed` once nothing remains.
- Limits: 8 leases at once, 4 being made, no new one with 3 unclean; identities 45000 to 49999, never reused; a 1 GiB hard
  quota for each lease, caps summing to no more than the lease volume less 2 GiB; 4 GiB free on the root volume.

## Still open

- A lease announced in a list is cleaned up through that list; a keeper that lost all its records sees a lease it made as
  an account it did not make, reports it unclean, and the owner clears it by hand.
- Nothing here has run against a real host.

# Contract cases

Cases that every implementation of the broker must pass, driven from outside. A case is data; each implementation
brings a driver that speaks the lines below. `scripts/conform-driver.ts` drives this one.

On a build or gate host, at the checkout root, without sudo (Python 3.10 or later, standard library only):

```sh
make conformance
```

A second implementation joins with another `--driver NAME=COMMAND`. Every case then runs for each ordered pair of
writer and reader, so a store written by one is also opened by the other.

## Driver protocol

One JSON object per line in, one per line out, until end of input (which closes the broker and exits 0).

| op | fields | result |
| --- | --- | --- |
| `open` | `dir` | |
| `sign_in` | | `cookie`: a console owner session, before any administrator exists |
| `call` | `cookie`, `method`, `path`, `body`, `key`, `headers`, `as` (`requester` or `keeper`: speak with that enrolled host's proof, and the requester's bearer) (all but `method` and `path` optional) | `status`, `code`, `replayed`, `body` |
| `drain` | | the broker now refuses new requests, as before an upgrade |
| `release` | | the broker hands over and finishes its calls. `refused`: a handover code, or null. `running`: calls it was still finishing |
| `release_request` | `text` | `attempt`: the attempt a hold file with that text asks a serving broker to release for, or null |
| `hold_stage` | `text` (absent when there is no hold file) | `stage`: `wait`, `prove` or `open`. `attempt`: the one to prove, or null |
| `listen_plan` | `listen_pid` (`self`, `other` or absent), `listen_fds` (optional) | `held`: a socket was handed to the broker. `refused`: a socket code, or null |
| `age_writes` | `seconds` | every saved console write is now that much older |
| `kept_writes` | | `claims`: keys still taken. `answers`: saved answers still stored |
| `format` | | `level`: the store's format, or null without a record. `writer_recorded` |
| `set_format` | `level` | the record now holds that level, as a newer release would leave it; null removes the record |
| `damage_format` | `how` | the record is replaced by a damaged one: `extra_row`, `missing_column` or `unsafe_level` |
| `writer` | `set` (optional) | `writer`: the recorded writer, after replacing it when `set` is given |
| `operator_token` | `how` | `damage` makes the operator token unusable; `restore` puts it back |
| `reopen` | `how` (optional) | closes and opens the store again; `handover` opens a broker that can hand over. `refused`: a store code, or null |
| `ssh_setup` | | Enrolls a keeper host and a requester host and binds a grant to the second. `cookie`, `grant`, `requester`, `keeper` |
| `later` | `seconds` | A time that many seconds from now, on a whole second: `at` (text) and `end` (seconds) |
| `ssh_approve` | `id` | The request is approved, as the console does it for the owner after a passkey |
| `repeated_stop` | | starts a broker process, stops it while a request is arriving and delivers further stop signals. `running_after_repeat`: the broker was still running after the further signals. `answered`: the arriving request then received its answer. `exit`: the exit status |

A reply is `{"ok": true, "result": ...}` or `{"ok": false, "message": TEXT}`; the second always fails the case.

## Case files

`cases/NAME.json` holds `steps`. A saved value may also stand inside a longer text as `${name}`, for example in a path. A step is a driver request with, optionally, `expect` (fields of the result, compared
with their JSON type), `counts` (lengths of lists in the result) and `save` (name a field, used later as `"$name"`).
`{"do": "switch"}` closes the writer and opens the same store with the reader. Only codes are compared, never text.

## Refusal codes

The set grows as refusals are touched; a refusal without a code is not yet part of the contract.

| code | status | meaning |
| --- | --- | --- |
| `write_key_invalid` | 400 | The `Idempotency-Key` is not 16 to 100 letters, digits, `-` or `_`. |
| `write_key_reused` | 409 | The key was used for a different workspace, method, path or body. |
| `write_in_progress` | 409 | The first attempt is still running. |
| `write_outcome_unknown` | 409 | The first attempt was interrupted or failed with a server error. It is not run again. |
| `write_answer_expired` | 409 | The first attempt was answered, with success or refusal, and the answer is no longer kept. |

## Protocol version

Requests under `/v1/` carry exactly one `OpenPassword-Protocol-Version: 1`, checked before the body is read.
`/v1/openapi.json`, `/v1/chat/completions`, `/v1/models` and `/v1/delegation/check` are answered without it.

| code | status | meaning |
| --- | --- | --- |
| `protocol_incompatible` | 426 | `reason`: `header_missing`, `header_duplicated` (sent twice, or a list) or `version_unsupported`. |

## Store format

The table `store_format` has one row (`id` 1): `level`, the oldest format a release must read to open the store;
`writer`, the version that last opened it; `written`, when, in milliseconds. This contract is level 1, and a store
without the record is level 1. Opening a store records the writer and never raises the level. A release that finds a
higher level than it reads, or a damaged record, refuses to open the store and changes no vault data and creates no
credential file. A record is sound when the table holds exactly one row, `id` 1, with a positive whole `level` and
`written`, neither above 2^53 - 1, and a non-empty `writer`; a later release may add columns.

| code | meaning |
| --- | --- |
| `store_format_newer` | The store's level is higher than this release reads. |
| `store_format_unreadable` | The record is not sound. |
| `operator_token_unusable` | An existing operator token file is not a private regular file holding a token. Nothing in the vault is changed. |

## Held socket

A service manager may keep the listening socket and hand it to the broker as descriptor 3, naming the process in
`LISTEN_PID` and the count in `LISTEN_FDS`. Variables naming another process are ignored. The broker takes exactly one
socket, listening on 127.0.0.1 at its configured port. While it closes it answers the requests that still reach it, and
waiting activity reads return at once; a connection it has not accepted waits for the next broker, and a new one it has
accepted is answered when its request arrives. Five seconds after closing began, a connection with no request that has
arrived in full, headers and body, and is still being answered is dropped; a request that has arrived in full is
answered however long that takes. A kept-alive connection idle between requests may be closed at once, and one
whose next request had only partly arrived together with the previous one counts as idle. A connection closes
once every request it has sent is answered; an answer prepared while closing that is the last one owed says that it
ends the connection. This covers an answer completed before closing began and not yet delivered. A count other
than one is refused before anything is opened. The socket itself can only be checked by listening on it, which happens
after the store is open: a start refused because of the descriptor or its address has already recorded its writer,
created any missing key files and started its engines, and it closes them again.

A held socket starts the broker whenever a caller is waiting, so an updater holds the broker itself, with a file it
names in `OPENPASSWORD_HOLD_FILE`. Absent, the broker serves. Reading `prove ATTEMPT` (1 to 64 letters, digits or
`-`), it opens the store, becomes healthy and accepts nobody. Anything else keeps it from opening the store. A broker
that has opened the store and then reads anything but `prove` or absence closes and exits; an updater still waits for
the process to be gone before it touches the store. For an attempt it writes `status` (`ok` or `failed`), `attempt`,
`version` and `pid` to `OPENPASSWORD_PROOF_FILE`, `ok` only while that attempt is still asked for; each new attempt is
checked afresh, and the report is removed when the stage moves on.

| code | meaning |
| --- | --- |
| `listen_socket_invalid` | The count is not exactly one, or the descriptor cannot be listened on. |
| `listen_socket_foreign` | The socket is not on 127.0.0.1 at the configured port. |

## Stopping

SIGTERM or SIGINT stops the broker: it accepts no new connection, finishes the requests it has and exits with status 0.
A further delivery of either signal changes nothing; the service manager decides when to end a broker that takes too long.

## Handover

Two brokers share the held socket, and one of them writes the vault. A broker with a held socket and a directory named
in `OPENPASSWORD_HANDOVER_DIR` (private, outside the vault directory) releases when its hold file reads
`release ATTEMPT`; a broker that starts and reads that waits. To release, it stops accepting, refuses new model calls
(`broker_updating`), finishes the requests that write the vault and every model call not yet sent to its provider, ends
its engines, empties the database log, lists the model calls still running, makes its database read-only and lets go of
the vault. It then writes `status` `released`, `attempt`, `version`, `pid` and `running` to the proof file, or `status`
`refused` with a `code`. A refusal before it stopped accepting changes nothing, and a later attempt is heard. A broker
that fails after that (`handover_timeout`, `handover_store_busy`) cannot serve again: it finishes what it had admitted
and exits. An updater stops a broker that does not report, and still waits for the process to be gone.

From the moment it starts to release, a broker answers every new request but health with `broker_updating`; requests it
had already admitted are served. A released broker finishes its listed calls for at most
60 seconds, then ends the rest: a stream with a last event whose data is
`{"error":{"code":"broker_update_interrupted", ...}}` (the event before it may be incomplete), a call not yet answered
with that code. It exits when they are over.

It records nothing in the vault. For each listed call it leaves `EXECUTION.settle.json` in the directory: `execution`,
`outcome` (`confirmed` or `ambiguous`), `status` (the provider's, or null) and `usage` (the provider's report with every
value that is not a number or an object replaced by null). Files appear whole. The list is `release-ID.json`: `pid`,
`deadline` in milliseconds, `executions`. A broker that serves, never one still proving itself, records each result
once, in one transaction, only while the call is unrecorded, and then removes the file. A listed call without a result
is recorded `ambiguous`, its charge held, once its broker is gone or ten seconds past the deadline. A starting broker
leaves the charges of listed and delivered calls reserved and holds the others. A file that cannot be read is renamed
to end in `.refused`.

| code | status | meaning |
| --- | --- | --- |
| `broker_updating` | 503 | Nothing was sent to the provider and nothing is billed. With `Retry-After`; a client may send it again. |
| `broker_update_interrupted` | 502 | The call was sent and may be billed. It is not retried without asking. |
| `handover_unconfigured` | | No held socket, or no handover directory. Nothing changes. |
| `handover_repeated` | | This broker was already asked to release. |
| `handover_in_progress` | | An earlier handover still has unrecorded calls. Nothing changes. |
| `handover_timeout` | | Requests in progress did not finish within ten seconds. |
| `handover_store_busy` | | The database log could not be emptied. |

`handover_directory_unsafe` stops a broker from starting.

## Console writes

`/admin/` and `/profile/` writes sent with an `Idempotency-Key` header are applied at most once per signed-in session
and key. A repeat within five minutes receives the saved answer with `OpenPassword-Replayed: true`, without a second
passkey approval. A saved answer becomes due for removal after those five minutes and a claim after 24 hours. A broker
removes what is due when it opens the store, on a one-minute timer while it runs, and before a keyed write, whether or
not another change is made; this is not a wall-clock guarantee.
The key stays claimed for 24 hours. Once the route has been reached the key is spent, refusals
included, because a route can use up a one-time ticket before it refuses; a corrected request needs a new key. A request
turned away before that (an invalid key, no session, a pending passkey approval, a draining broker) leaves the key free.
Sign-in, sign-out, switching workspace and revealing a stored value ignore the header.

## Leased SSH access

A requester asks for a short-lived user on a target host with a public key it just made. The owner approves that exact
request with a passkey, bound to the request's digest. The host's keeper reads a signed, complete list of the leases it
should hold and reports each one ready or removed. One certificate is issued for one lease, once. Every refusal below has
a status and a code, and a case in `ssh.lease.lifecycle` or a test where the case driver cannot reach it (a refusal that
needs a passkey assertion or the passing of time: `ssh_request_changed`, `ssh_request_denied`, `ssh_request_expired`,
`ssh_target_changed`, `ssh_grant_unbound`).

| code | status | meaning |
| --- | --- | --- |
| `ssh_grant_unbound` | 403 | The grant is not bound to an enrolled host. |
| `ssh_host_unavailable` | 503 | The keeper has not polled for 60 seconds, or the target holds as many leases as it may. |
| `ssh_host_not_ready` | 409 | The lease is approved but the keeper has not reported it ready. |
| `ssh_lease_invalid` | 409 | The call does not fit the lease's state: a second issue, or a keeper report out of order. |
| `ssh_lease_ended` | 410 | The lease has ended, or is ending. |
| `ssh_request_changed_under_key` | 409 | The idempotency key was used for a different request. |
| `ssh_requests_open_limit` | 429 | The grant already has three open requests. |
| `ssh_passkey_required` | 403 | The owner has no passkey enrolled, so nothing can be approved. |
| `ssh_request_changed` | 409 | The digest shown to the owner is not the digest of the stored request. |
| `ssh_request_denied` | 403 | The owner denied the request. |
| `ssh_request_expired` | 410 | Nobody decided within 600 seconds. |
| `ssh_request_not_approved` | 409 | The request is still waiting for the owner. |
| `ssh_target_changed` | 409 | The target was edited or retired after the request was made, or an edit would move leases that are still on the host. |
| `ssh_target_invalid` | 422 | The target's source prefixes or keeper host are not acceptable. |
| `ssh_public_key_invalid` | 422 | Expected exactly one `ssh-ed25519` public key. |
| `ssh_sequence_exhausted` | 409 | The target's list numbers are used up until the owner replaces its list key. |
| `ssh_lifetime_invalid` | 422 | A lease or login time outside what the target allows. A lease is at least 300 seconds, so that it outlasts the host's two minutes to make the user and leaves room to issue; a login window is at least 60 seconds and no longer than the lease. |
| `ssh_cleanup_unverified` | 409 | The owner tried to clear an unclean lease before the keeper reported it removed with every count zero. |

### Lifecycle rules the cases rely on

- **The list.** `poll` takes `{seen}`, the number of the list the keeper last took, and answers with a signed list, version 2: `{v, host, sequence, issued, wanted, cleanup}`. `wanted`
  holds the leases the host should hold, each `{lease, user, end}`. `cleanup` names, as `{lease, user}`, every lease the
  host may still hold and no longer should (announced, not verified gone: ending, failed, expired or unclean), so that a
  keeper reports each one whether or not it ever recorded it. A draining target's list has an empty `wanted` and its
  `cleanup`. The sequence only rises: it is more than the last the broker gave, more than `seen`, and at least the
  broker's clock in milliseconds. So a broker restored from an older copy, even onto a clock that is behind, numbers its
  next list past what its keeper took, while the keeper never reads an older list again. No list number is above
  4503599627370496 (2^52): a `seen` above it is refused as invalid, and when the next number would pass it the poll is
  refused (`ssh_sequence_exhausted`). Numbers run that high only if one was claimed; the owner then replaces the target's
  list key (`POST /admin/ssh/targets/{id}/list-key`), which starts the count again under a key no earlier list was signed
  with, and pins the new key on the host.
- **Reports.** `{lease_id, state, counts}`, with `state` `ready`, `failed`, `removed`, `unclean` or `enforced`.
  `enforced` carries `end` (seconds): the keeper enforces that end or an earlier one; it may not be later than the end at
  approval (`ssh_lifetime_invalid`), and only moves earlier. A `removed` for a lease still live and not past its end is
  refused, except with `reason: "host_restarted"`, the `boot` that removed it, and a verified removal: a restart ends
  every lease. A removal is verified only with counts for `accounts`, `processes`, `files`, `groups` and `ids`, every
  count given being zero; anything less closes nothing. The boot is recorded for correlation (`restart_boot`); it is
  the keeper's own word and proves nothing by itself. Repeating a report changes nothing.
- **An earlier end.** The owner may `POST /admin/ssh/requests/{id}/shorten` `{end}` for a live lease, with a time in the
  future earlier than the present end (a later one is refused, `ssh_lifetime_invalid`). The broker issues no certificate
  past it from that moment; the keeper reads it in the list, enforces it and confirms with `enforced`. Until then the
  request shows it as `requested_end`; what the host is known to enforce is `enforced_end`.
- **Announced leases.** A lease is announced when a signed list the keeper fetched names it. One that ends before that
  (the requester or owner ends it, or the target is retired) cannot be on the host: the broker closes it as `removed`
  itself, and nothing waits for a report. An announced lease may be on the host, and stays so until the keeper reports it
  `removed` with at least one count and every count zero (a verified removal). An `unclean` report, or a removal with a
  non-zero or missing count, does not close it, and takes back any earlier verified removal.
- **Approval checks again.** At approval, in the same transaction, the broker checks the requester's live authority: the
  grant is still active and unexpired, still bound to the host that asked, that host is still enrolled and its issuer
  still allowed (`ssh_grant_unbound` otherwise), and the broker is not paused. It checks the grant is still allowed on
  the target, the keeper has polled within 60 seconds, and the host's limits hold: places (a lease that is made, in use,
  or announced and not yet verified removed, whether `ending`, `failed`, `expired` or `unclean`, keeps its place), at most
  four being made at once, and fewer than three `unclean` until the owner clears them. The three limits are counted
  apart. A refusal is `ssh_target_changed` or `ssh_host_unavailable`. A paused broker makes no approved lease: it stays
  approved and fails if the pause outlasts the two minutes to make it.
- **Approved, not yet announced.** A lease approved against one revision of a target is made only under that revision:
  an edit of the target closes every approved lease the keeper has not been told of (state `removed`, audit event
  `SSH lease closed before it was made: the target changed`), and a poll closes any that an edit missed instead of
  promoting it.
- **Editing a target.** While announced leases are not yet verified removed, the keeper host, the source prefixes and the
  grants of the target do not change, and a retired target is not brought back: the edit is refused with
  `ssh_target_changed`. End the leases and wait for their removal first. A name or a limit may change.
- **Retiring a target.** Its leases end. The old keeper keeps a restricted channel until every announced lease is
  verified removed: `poll` answers with a signed, empty list (remove everything) and nothing new is made; `report` takes
  only `removed` and `unclean`. After that the channel is closed.
- **Unclean leases.** An `unclean` lease counts against its host's budget of three. When the keeper reports it `removed`
  verified (as above), the owner may `POST /admin/ssh/leases/{id}/clear`: the lease becomes
  `cleared`, no longer counts, and the audit trail records `SSH unclean lease cleared by owner`.
- **Withdrawal and timeout.** A request the requester ends before anyone decided ends as `expired`, the same state as a
  request nobody decided on within 600 seconds. The audit trail tells them apart: `SSH request withdrawn` against
  `SSH request expired undecided`.

### An earlier build's database

The lease tables are unreleased. A database made by an earlier build should be empty or drained before this one opens
it. If it is not, the migration treats every lease that was ever approved as announced, so that none is closed without
the keeper's report; leases that were already `ending`, `failed`, `expired` or `unclean` then keep their places until a
verified removal is reported.

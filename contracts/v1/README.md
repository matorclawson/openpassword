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
| `call` | `cookie`, `method`, `path`, `body`, `key` | `status`, `code`, `replayed`, `body` |
| `drain` | | the broker now refuses new requests, as before an upgrade |
| `age_writes` | `seconds` | every saved console write is now that much older |
| `kept_writes` | | `claims`: keys still taken. `answers`: saved answers still stored |
| `format` | | `level`: the store's format, or null without a record. `writer_recorded` |
| `set_format` | `level` | the record now holds that level, as a newer release would leave it; null removes the record |
| `reopen` | | closes and opens the store again. `refused`: a store format code, or null |

A reply is `{"ok": true, "result": ...}` or `{"ok": false, "message": TEXT}`; the second always fails the case.

## Case files

`cases/NAME.json` holds `steps`. A step is a driver request with, optionally, `expect` (fields of the result, compared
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

## Store format

The table `store_format` has one row (`id` 1): `level`, the oldest format a release must read to open the store;
`writer`, the version that last opened it; `written`, when, in milliseconds. This contract is level 1, and a store
without the record is level 1. Opening a store records the writer and never raises the level. A release that finds a
higher level than it reads, or a damaged record, refuses to open the store and changes nothing in it.

| code | meaning |
| --- | --- |
| `store_format_newer` | The store's level is higher than this release reads. |
| `store_format_unreadable` | The record is missing its row or does not hold a positive whole number. |

## Console writes

`/admin/` and `/profile/` writes sent with an `Idempotency-Key` header are applied at most once per signed-in session
and key. A repeat within five minutes receives the saved answer with `OpenPassword-Replayed: true`, without a second
passkey approval. The saved answer is removed after those five minutes and the claim after 24 hours, whether or not
another change is made: a broker clears them when it opens the store and at least once a minute while it runs.
The key stays claimed for 24 hours. Once the route has been reached the key is spent, refusals
included, because a route can use up a one-time ticket before it refuses; a corrected request needs a new key. A request
turned away before that (an invalid key, no session, a pending passkey approval, a draining broker) leaves the key free.
Sign-in, sign-out, switching workspace and revealing a stored value ignore the header.

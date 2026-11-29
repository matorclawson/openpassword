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
| `write_key_reused` | 409 | The key was used for a different method, path or body. |
| `write_in_progress` | 409 | The first attempt is still running. |
| `write_outcome_unknown` | 409 | The first attempt was interrupted or failed with a server error. It is not run again. |
| `write_completed` | 409 | The first attempt finished and its answer is no longer kept. |

## Console writes

`/admin/` and `/profile/` writes sent with an `Idempotency-Key` header are applied once per signed-in session and key.
A repeat within five minutes receives the saved answer with `OpenPassword-Replayed: true`, without a second passkey
approval. The key stays claimed for 24 hours. A refused request (status 400 to 499) frees its key. Sign-in, sign-out
and revealing a stored value ignore the header.

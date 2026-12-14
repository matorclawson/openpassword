# Key deposits

A key deposit moves a service key from a file on an enrolled computer into OpenPassword without anyone pasting it. The computer sends the key; the owner sees only the service, the account name and ID, the computer's name and a fingerprint of the key, and adds it as a connection with a passkey approval. Until then nothing can use the key.

## Deposit a key

On a computer enrolled as a host (`openpassword host connect`) with its signing bridge running (`openpassword host serve`, `OPENPASSWORD_HOST_SOCKET` set):

```sh
openpassword key deposit google_gemini "Gemini images" example-project ./service.env GEMINI_API_KEY --wait
```

The arguments are the provider ID, the account name, the account email or ID, the env file and the variable name. The CLI reads that one variable from the file without running it: `NAME=value`, `export NAME=value` and a value in single or double quotes without escapes are accepted, and a variable set more than once is refused. The key is never printed or written anywhere. The CLI prints one line of JSON with `deposit_id`, `state`, `fingerprint`, `url` and `expires_at`. With `--wait` it then waits for the owner and prints the final `state` and `connection_id`; it exits non-zero if the deposit was refused or expired.

To pipe the key instead of naming a file, put `--stdin` in place of the file and variable: `printf '%s\n' "$KEY" | openpassword key deposit openai "Models" example-org --stdin`. The key must be the only line, and a terminal is not read.

`openpassword key fingerprint ./service.env GEMINI_API_KEY` prints only the fingerprint, to compare keys held in several files without sending any of them.

The fingerprint is the first 16 hexadecimal characters of the key's SHA-256. It tells keys apart; it cannot be turned back into the key.

## Approve it

The deposit appears in the console under **Approvals** as "Add a key for …", and at the `url` the CLI printed. Compare the fingerprint with the one the computer printed, then press **Add connection** and confirm with your passkey. Adding a key needs a passkey even if your profile has none yet. The key becomes a connection owned by the organization. Agents can use it only through access you give, as for any other connection. **Refuse** discards it.

## Keys for services OpenPassword does not call

Use the provider ID `stored_secret` for a key of a service OpenPassword has no operations for. It is kept sealed as a connection with its account name and ID, so it no longer has to sit in files, and no agent can read it. The account name says which service it belongs to. Until its owner sets a call policy (below), nothing can use it.

## Using a stored key

An agent can use a stored key without ever receiving it: it calls the service through OpenPassword, which adds the key to one header.

1. Set a call policy on the connection, as its owner, with a passkey approval:

   ```sh
   curl -X PUT https://vault.example.com/admin/connections/con_example/call-policy \
     -H 'Content-Type: application/json' --cookie "$SESSION" \
     -d '{"origin":"https://api.example.com","header":"Authorization","prefix":"Bearer ","methods":["GET","POST"],"paths":["/v1/voices","/v1/speech"]}'
   ```

   Setting or removing a policy always needs a passkey approval: enroll a passkey on your profile first.

   The origin is `https://` and a host, nothing more. Paths are compared case-sensitively, after OpenPassword decodes encoded letters, digits, `-`, `_` and `~` (an encoded dot, slash or other reserved character is refused), and the call is sent in that same form. To let the agent send its own `x-` headers, list them in `"headers"`, for example `"headers":["x-request-id"]`; without it the agent may send only `content-type`, `accept` and `accept-language`. The key goes in `header` after `prefix`. Only the listed methods and the paths under the listed prefixes can be called. Requests are capped at `max_request_bytes` (1 MiB unless set, at most 10 MiB) and answers at `max_response_bytes` (10 MiB unless set, at most 50 MiB). `DELETE` on the same path removes the policy. Either change stops calls approved under the earlier policy.
2. Give the agent a grant with the operation `stored_secret.call`.
3. The agent invokes `POST /v1/operations/stored_secret.call:invoke` with `arguments` such as `{"method":"GET","path":"/v1/voices","query":{"page":"1"}}`. A `GET` runs at once. Any other method waits for your approval of that exact request, which shows the method, the address, the query and header names and the body's size, never the key.

The service at the origin receives the key with every call: set a policy only for a service you trust with that key. OpenPassword refuses an answer that repeats the key as it is, but it cannot recognise the key in an answer that encodes, splits or hashes it, so that check does not make an untrusted service safe; the trust you place in the service, and where the key may be sent, are what protect it. OpenPassword sends only to public addresses, checked each time the host is resolved, unless the operator lists the host in `OPENPASSWORD_SECRET_CALL_PRIVATE_HOSTS` (see [operations](operations.md#request-limits)).

The approval shows the query and header values and the body exactly as they are sent, up to 16 KiB together, with the body's size and sha256. A write with anything that cannot be shown that way (a binary or non-text body, or more than 16 KiB in all) is refused unless the policy sets `"opaque_writes": true`; with it you approve such writes seeing only the size and digest of what is not shown, not what it says.

A body over 64 KiB is accepted only from an agent whose grant is not bound to an enrolled host: a host-bound agent sends at most 64 KiB in one stored-key call.

The agent may send `content-type`, `accept`, `accept-language` and the `x-` headers the policy lists, never the key's header. OpenPassword never follows a redirect, refuses an answer larger than the cap or one that echoes the key, and hands back the status, a few headers (`content-type`, `content-length`, `retry-after`, `x-request-id`, `request-id`) and the body as base64. The exact rules are in the [contract](../contracts/v1/README.md#calls-with-a-stored-key).

## Limits

- Only the owner can approve or refuse. Adding a key always needs a passkey approval: an owner who has not added a passkey is refused until they do. Refusing needs the same approval as any other console change: a passkey approval once the owner has a passkey.
- A deposit is accepted for these provider IDs: `google_gemini`, `openai`, `openrouter`, `moonshot`, `nebius`, `kit`, `loops`, `hubspot`, `telegram`, `twilio`, `github_read`, `supabase`, `supabase_data`, and `stored_secret`, the key for a service OpenPassword has no fixed operations for, described above. Services that sign in through the browser, such as `google_workspace`, `notion` and the social networks, and a separate gateway's scoped token (`remote_gateway`) are refused and added from the console.
- A deposit lasts 24 hours. The sealed key is discarded when the deposit is approved or refused. After expiry it is discarded within a minute while the broker runs, at the next start if the broker was stopped, and whenever the deposit is read. A broker handing over to a new release leaves this to the new one.
- The same key for the same service from the same computer is one deposit, however often it is sent with the same account name and ID. Sent under another name or ID while the first is waiting, it is refused: refuse the waiting one first.
- One computer may have at most 20 deposits waiting.
- A deposit from a computer that has since been removed cannot be approved.

## HTTP

`POST /v1/connections/deposits` with `{"provider","label","external_identity","secret"}`, signed by the enrolled host, answers with `id`, `state`, `fingerprint`, `url` and `expires_at`. `GET /v1/connections/deposits/{id}`, signed by the same host, answers with `state`, `fingerprint` and, once added, `connection_id`. See the [OpenAPI document](http-api.md).

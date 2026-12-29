# op-app-handshake/v1

Connects an application to an OpenPassword installation for sign-in (OpenID Connect, authorization code with PKCE).
The owner pastes one token into the application and compares one six-character code. Nobody types an address or copies a
client secret.

## 1. Invite

The owner makes an invite in OpenPassword (`POST /api/admin/pairings`, body `{"local": false, "days": 365}`). It lasts ten
minutes and can be claimed once. The token is:

    op1.<base64url(JSON {"v":1,"iss":"https://pass.example.com","pid":"pair_…","t":"…"})>

`iss` is OpenPassword's own address, `pid` names the invite and `t` is its secret. Treat the token as a password.

## 2. Claim (application to OpenPassword)

The application decodes `iss` and accepts `https` only, or `http://127.0.0.1` when it is itself run for local use. It
reads `${iss}/.well-known/openid-configuration` for `op_pairing_claim_endpoint` and `op_pairing_finalize_endpoint`,
makes a fresh X25519 key pair and sends:

    POST op_pairing_claim_endpoint
    {"pid":"…","t":"…","app_name":"Example","redirect_uri":"https://app.example.com/auth/callback",
     "client_type":"server","public_key":"<base64url raw X25519 public key>"}

`client_type` is `server` for an application that can keep a secret, `native` otherwise. The redirect URI must be
`https`, or `http` on `127.0.0.1` or `localhost` for an invite made with `local`; no query or fragment. The answer is
`{"code":"a1b2c3","expires_at":"…"}`. The application shows the code.

    code = first 6 hex characters of SHA-256("op-app-handshake/v1\n" + pid + "\n" + redirect_uri + "\n" + public_key)

The application computes it too and refuses an answer that differs.

## 3. Approve (owner)

OpenPassword shows the claimed name, redirect URI and code. The owner checks that the address is the application's and
that the codes match, then approves (with a passkey where one is enrolled).

## 4. Finalize (application to OpenPassword)

The application asks until the owner has approved, no more than once every two seconds:

    POST op_pairing_finalize_endpoint
    {"pid":"…","t":"…"}

`202 {"status":"pending"}` until then. Once approved, once only:

    {"issuer":"…","client_id":"app_…",
     "client_secret_sealed":{"epk":"…","iv":"…","ciphertext":"…","tag":"…"}}

`client_secret_sealed` is present for `server`. To open it: shared = X25519(private key, epk);
key = HKDF-SHA-256(shared, salt = pid, info = "op-app-handshake/v1 client_secret", 32 bytes); decrypt with AES-256-GCM,
the 96-bit `iv`, additional data = `client_id`. All values are base64url. A lost answer means a new invite.

From here on it is ordinary OpenID Connect.

## Errors

| Status | `error` | Meaning |
| --- | --- | --- |
| 400 | `invalid_request` | A field is missing or malformed |
| 401 | `invalid_invite` | Unknown, ended, collected, or the wrong secret |
| 409 | `already_claimed` | Another claim holds this invite: make a new one, and check who else saw the token |
| 422 | `invalid_redirect_uri` | The address is not allowed |
| 429 | | Too many requests from this address; wait a minute |

## Not part of v1

An application that cannot reach OpenPassword from its server has no way through this flow yet. A second, pasted-back
counter-token (`op2.…`) is reserved for that case and is not implemented; register such an application by hand.

# Edge templates

Starting points for putting a TLS reverse proxy in front of a systemd installation. They are templates: read them,
replace the example names, and check the result with your own tools.

| File | What it is |
| --- | --- |
| `Caddyfile` | One Caddy site that forwards to the console on `127.0.0.1:3000` |
| `caddy-wait-for-interface.conf` | systemd drop-in: Caddy waits for a late network interface at boot |
| `network-policy.example.hujson` | Example Tailscale policy for an installation reachable only over your private network |

## Use

On the server, as the administrator with sudo:

1. Copy `Caddyfile` to `/etc/caddy/Caddyfile` (merge it if you already have sites) and replace `vault.example.com`.
2. Run `caddy validate --config /etc/caddy/Caddyfile`, then `systemctl restart caddy`.
3. In a broker unit drop-in (`systemctl edit openpassword-broker`) set
   `OPENPASSWORD_WEB_ORIGIN=https://vault.example.com` and, for a proxy on the same host,
   `OPENPASSWORD_TRUST_PROXY=127.0.0.1`. See "Request limits" in `docs/operations.md`. Restart both OpenPassword
   units.
4. Keep ports 3000 and 4141 closed to other machines; both services listen on loopback.

`admin off` disables Caddy's local admin endpoint, so `caddy reload` does not work: restart the unit instead, or remove
the line.

Keep the proxy's response timeout above 20 seconds.

## What is tested and what is not

`tests/edge-templates.test.ts` checks that the Caddy site forwards to the console unit's port, that the policy example
parses and names only SSH and HTTPS ports, and that the boot wait's shell loop succeeds or fails with stand-ins for
`ip` and `sleep`.

Not tested: `caddy validate` or a running Caddy with this file, certificate issuance, the drop-in under systemd on a
real boot, the policy in a Tailscale account, and the request path from a browser through this proxy to the console
and broker.

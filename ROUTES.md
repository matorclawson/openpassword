# Routes

Which file answers each address. `tests/route-map.test.ts` fails when a page, redirect, forwarded path or broker endpoint is added, removed or moved and this file does not say so. The view and backend files named for a page are kept by hand; the test checks only that they exist.

## Pages

Each page is `app/(console)<path>/page.tsx`, inside `app/(console)/layout.tsx`. The workspace a page shows comes from `GET /api/admin/workspace`.

| Path | View | Backend |
| --- | --- | --- |
| `/` | `app/(console)/page.tsx` | `server/service.ts` |
| `/activity` | `app/(console)/activity/page.tsx`<br>`app/screens/activity.tsx`<br>`app/activity-feed.tsx`<br>`app/screens/approvals.tsx`<br>`app/screens/waiting.tsx` | `server/service.ts`<br>`server/remote-mcp.ts`<br>`server/secret-access.ts` |
| `/activity/usage` | `app/(console)/activity/usage/page.tsx`<br>`app/consumption.tsx` | `server/service.ts`<br>`server/consumption.ts` |
| `/agents` | `app/(console)/agents/page.tsx`<br>`app/screens/agent-access.tsx` | `server/service.ts`<br>`server/remote-mcp.ts` |
| `/approvals` | `app/(console)/approvals/page.tsx`<br>`app/screens/approvals.tsx`<br>`app/screens/approval-cards.tsx`<br>`app/service-asks.tsx`<br>`app/service-budget.tsx`<br>`app/service-calls.tsx`<br>`app/key-access.tsx` | `server/service.ts`<br>`server/remote-mcp.ts`<br>`server/secret-access.ts`<br>`server/ssh-broker.ts` |
| `/approvals/[id]` | `app/(console)/approvals/[id]/page.tsx`<br>`app/screens/approvals.tsx` | `server/service.ts` |
| `/bundles/[id]` | `app/(console)/bundles/[id]/page.tsx`<br>`app/bundle-page.tsx` | `server/bundles.ts` |
| `/computers/approve/[id]` | `app/(console)/computers/approve/[id]/page.tsx`<br>`app/host-request-page.tsx` | `server/hosts.ts` |
| `/deposits/[id]` | `app/(console)/deposits/[id]/page.tsx`<br>`app/deposit-page.tsx` | `server/deposits.ts` |
| `/device` | `app/(console)/device/page.tsx`<br>`app/screens/agent-access.tsx` | `server/service.ts` |
| `/login` | `app/(console)/login/page.tsx`<br>`app/authentication.tsx` | `server/console-auth.ts`<br>`server/passkeys.ts` |
| `/overview` | `app/(console)/overview/page.tsx`<br>`app/screens/overview.tsx` | `server/service.ts` |
| `/settings` | `app/(console)/settings/page.tsx`<br>`app/screens/workspace-settings.tsx`<br>`app/authentication.tsx` | `server/service.ts`<br>`server/console-auth.ts` |
| `/settings/about` | `app/(console)/settings/about/page.tsx` | `server/service.ts` |
| `/settings/applications` | `app/(console)/settings/applications/page.tsx`<br>`app/screens/workspace-settings.tsx`<br>`app/application-details.tsx` | `server/delegation.ts` |
| `/settings/computers` | `app/(console)/settings/computers/page.tsx`<br>`app/screens/workspace-settings.tsx`<br>`app/host-directory.tsx` | `server/hosts.ts`<br>`server/ssh-broker.ts` |
| `/settings/people` | `app/(console)/settings/people/page.tsx`<br>`app/screens/workspace-settings.tsx` | `server/service.ts` |
| `/settings/security` | `app/(console)/settings/security/page.tsx`<br>`app/screens/workspace-settings.tsx`<br>`app/authentication.tsx`<br>`app/feed-token.tsx`<br>`app/private-vault.tsx` | `server/console-auth.ts`<br>`server/passkeys.ts`<br>`server/activity-feed.ts`<br>`server/personal-vault.ts`<br>`server/read-shares.ts`<br>`server/vault-devices.ts`<br>`server/private-migration.ts` |
| `/settings/team` | `app/(console)/settings/team/page.tsx`<br>`app/team-overview.tsx`<br>`app/screens/vault.tsx` | `server/service.ts` |
| `/settings/updates` | `app/(console)/settings/updates/page.tsx`<br>`app/updates-panel.tsx` | `server/service.ts`<br>`server/updates.ts` |
| `/vault` | `app/(console)/vault/page.tsx`<br>`app/screens/vault.tsx`<br>`app/accounts.tsx`<br>`app/private-items.tsx` | `server/service.ts`<br>`server/personal-vault.ts`<br>`server/read-shares.ts`<br>`server/vault-devices.ts` |
| `/vault/[id]` | `app/(console)/vault/[id]/page.tsx`<br>`app/screens/vault.tsx`<br>`app/private-items.tsx` | `server/service.ts`<br>`server/personal-vault.ts`<br>`server/read-shares.ts`<br>`server/vault-devices.ts` |
| `/vault/[id]/history` | `app/(console)/vault/[id]/history/page.tsx`<br>`app/screens/vault.tsx` | `server/service.ts` |

## Other web routes

| Path | Handler |
| --- | --- |
| `/health` | `app/health/route.ts` |
| `/login/reset` | `app/login/reset/page.tsx` |

## Redirects

In `next.config.ts`.

| From | To |
| --- | --- |
| `/grants` | `/agents` |
| `/agent-access` | `/agents` |
| `/consumption` | `/activity/usage` |
| `/workspace` | `/settings` |
| `/team` | `/settings/team` |
| `/updates` | `/settings/updates` |
| `/private-vault` | `/vault` |
| `/vault/private` | `/vault` |
| `/connections` | `/vault` |
| `/integrations` | `/vault` |

## Forwarded to the broker

In `next.config.ts`: the path on the web server, and the path the broker receives.

| Path | To |
| --- | --- |
| `/v1/:path*` | `/v1/:path*` |
| `/api/:path*` | `/:path*` |
| `/hooks/:id` | `/hooks/:id` |
| `/delegate` | `/delegate` |
| `/delegate/confirm` | `/delegate/confirm` |
| `/delegate/exchange` | `/delegate/exchange` |
| `/delegate/status` | `/delegate/status` |
| `/oidc/:path*` | `/oidc/:path*` |
| `/.well-known/openid-configuration` | `/.well-known/openid-configuration` |
| `/.well-known/openpassword-jwks.json` | `/.well-known/openpassword-jwks.json` |
| `/.well-known/openpassword-delegation-keys.json` | `/.well-known/openpassword-delegation-keys.json` |

## Broker endpoints
The paths as the broker registers them: `/admin/items` below is `/api/admin/items` in a browser.

| Method | Path | Handler |
| --- | --- | --- |
| GET | `/.well-known/openid-configuration` | `server/oidc.ts` |
| GET | `/.well-known/openpassword-delegation-keys.json` | `server/delegation.ts` |
| GET | `/.well-known/openpassword-jwks.json` | `server/delegation.ts` |
| GET | `/activity` | `server/activity-feed.ts` |
| GET | `/activity/stream` | `server/activity-feed.ts` |
| GET | `/admin/activity` | `server/service.ts` |
| DELETE | `/admin/activity-token` | `server/activity-feed.ts` |
| POST | `/admin/activity-token` | `server/activity-feed.ts` |
| GET | `/admin/apis` | `server/http-api.ts` |
| POST | `/admin/apis` | `server/http-api.ts` |
| DELETE | `/admin/apis/:id` | `server/http-api.ts` |
| POST | `/admin/apis/:id` | `server/http-api.ts` |
| POST | `/admin/apis/:id/grants` | `server/http-api-calls.ts` |
| POST | `/admin/apis/calls/:id/approve` | `server/http-api-calls.ts` |
| POST | `/admin/apis/calls/:id/deny` | `server/http-api-calls.ts` |
| POST | `/admin/approvals/:id` | `server/service.ts` |
| GET | `/admin/apps` | `server/delegation.ts` |
| POST | `/admin/apps` | `server/delegation.ts` |
| POST | `/admin/apps/:id` | `server/delegation.ts` |
| GET | `/admin/authentication` | `server/console-auth.ts` |
| DELETE | `/admin/authentication/:provider` | `server/console-auth.ts` |
| POST | `/admin/authentication/:provider` | `server/console-auth.ts` |
| GET | `/admin/billing/holds` | `server/service.ts` |
| POST | `/admin/billing/holds/:id` | `server/service.ts` |
| GET | `/admin/build` | `server/service.ts` |
| GET | `/admin/bundles/:id` | `server/bundles.ts` |
| POST | `/admin/bundles/:id/approve` | `server/bundles.ts` |
| POST | `/admin/bundles/:id/refuse` | `server/bundles.ts` |
| POST | `/admin/bundles/:id/stop` | `server/bundles.ts` |
| POST | `/admin/connections` | `server/service.ts` |
| DELETE | `/admin/connections/:id` | `server/service.ts` |
| DELETE | `/admin/connections/:id/call-policy` | `server/service.ts` |
| PUT | `/admin/connections/:id/call-policy` | `server/service.ts` |
| POST | `/admin/connections/:id/label` | `server/service.ts` |
| GET | `/admin/connections/:id/move` | `server/connection-move.ts` |
| POST | `/admin/connections/:id/move` | `server/connection-move.ts` |
| POST | `/admin/connections/:id/oauth-reconnect` | `server/service.ts` |
| POST | `/admin/connections/:id/oauth-refresh` | `server/service.ts` |
| DELETE | `/admin/connections/:id/reveal` | `server/service.ts` |
| PUT | `/admin/connections/:id/reveal` | `server/service.ts` |
| POST | `/admin/connections/:id/rotate` | `server/service.ts` |
| POST | `/admin/connections/:id/sharing` | `server/service.ts` |
| GET | `/admin/consumption` | `server/service.ts` |
| DELETE | `/admin/delegation/grants/:id` | `server/delegation.ts` |
| POST | `/admin/delegation/signing-key/rotate` | `server/delegation.ts` |
| GET | `/admin/deposits/:id` | `server/deposits.ts` |
| POST | `/admin/deposits/:id/approve` | `server/deposits.ts` |
| POST | `/admin/deposits/:id/refuse` | `server/deposits.ts` |
| POST | `/admin/dispatch` | `server/service.ts` |
| POST | `/admin/dispatch/:provider` | `server/service.ts` |
| POST | `/admin/dispatch/:provider/:operation` | `server/service.ts` |
| GET | `/admin/fleet-keys` | `server/hosts.ts` |
| POST | `/admin/fleet-keys` | `server/hosts.ts` |
| DELETE | `/admin/fleet-keys/:id` | `server/hosts.ts` |
| POST | `/admin/grants` | `server/service.ts` |
| DELETE | `/admin/grants/:id` | `server/service.ts` |
| POST | `/admin/host-requests/:id/approve` | `server/hosts.ts` |
| POST | `/admin/host-requests/:id/deny` | `server/hosts.ts` |
| POST | `/admin/host-requests/:id/view` | `server/hosts.ts` |
| POST | `/admin/hosts` | `server/hosts.ts` |
| DELETE | `/admin/hosts/:id` | `server/hosts.ts` |
| POST | `/admin/intake` | `server/service.ts` |
| GET | `/admin/items` | `server/service.ts` |
| POST | `/admin/items` | `server/service.ts` |
| DELETE | `/admin/items/:id` | `server/service.ts` |
| GET | `/admin/items/:id` | `server/service.ts` |
| POST | `/admin/items/:id` | `server/service.ts` |
| GET | `/admin/items/:id/history` | `server/service.ts` |
| POST | `/admin/items/:id/restore` | `server/service.ts` |
| POST | `/admin/items/:id/reveal` | `server/service.ts` |
| GET | `/admin/items/:id/versions` | `server/service.ts` |
| POST | `/admin/login` | `server/service.ts` |
| POST | `/admin/logout` | `server/service.ts` |
| GET | `/admin/mcp` | `server/remote-mcp.ts` |
| POST | `/admin/mcp` | `server/remote-mcp.ts` |
| DELETE | `/admin/mcp/:id` | `server/remote-mcp.ts` |
| POST | `/admin/mcp/:id/asks/:grant/refuse` | `server/remote-mcp.ts` |
| POST | `/admin/mcp/:id/budget-asks/:grant/refuse` | `server/remote-mcp.ts` |
| POST | `/admin/mcp/:id/budgets` | `server/remote-mcp.ts` |
| DELETE | `/admin/mcp/:id/budgets/:grant` | `server/remote-mcp.ts` |
| POST | `/admin/mcp/:id/grants` | `server/remote-mcp.ts` |
| POST | `/admin/mcp/:id/rate` | `server/remote-mcp.ts` |
| POST | `/admin/mcp/:id/tools` | `server/remote-mcp.ts` |
| POST | `/admin/mcp/calls/:id/approve` | `server/remote-mcp.ts` |
| POST | `/admin/mcp/calls/:id/correct` | `server/remote-mcp.ts` |
| POST | `/admin/mcp/calls/:id/deny` | `server/remote-mcp.ts` |
| POST | `/admin/mcp/calls/:id/spend` | `server/remote-mcp.ts` |
| POST | `/admin/mcp/complete` | `server/remote-mcp.ts` |
| POST | `/admin/members` | `server/service.ts` |
| DELETE | `/admin/members/:id` | `server/service.ts` |
| POST | `/admin/oauth/google` | `server/service.ts` |
| POST | `/admin/oauth/notion` | `server/service.ts` |
| POST | `/admin/pairings` | `server/oidc-pairing.ts` |
| DELETE | `/admin/pairings/:id` | `server/oidc-pairing.ts` |
| GET | `/admin/pairings/:id` | `server/oidc-pairing.ts` |
| POST | `/admin/pairings/:id/approve` | `server/oidc-pairing.ts` |
| GET | `/admin/secret-access` | `server/secret-access.ts` |
| POST | `/admin/secret-access/:id/approve` | `server/secret-access.ts` |
| POST | `/admin/secret-access/:id/deny` | `server/secret-access.ts` |
| POST | `/admin/secret-access/:id/revoke` | `server/secret-access.ts` |
| DELETE | `/admin/secret-items/:id/rules` | `server/secret-access.ts` |
| PUT | `/admin/secret-items/:id/rules` | `server/secret-access.ts` |
| POST | `/admin/secret-rules` | `server/secret-access.ts` |
| DELETE | `/admin/secret-rules/:id` | `server/secret-access.ts` |
| POST | `/admin/ssh/leases/:id/clear` | `server/ssh-broker.ts` |
| GET | `/admin/ssh/requests` | `server/ssh-broker.ts` |
| GET | `/admin/ssh/requests/:id` | `server/ssh-broker.ts` |
| POST | `/admin/ssh/requests/:id` | `server/ssh-broker.ts` |
| POST | `/admin/ssh/requests/:id/end` | `server/ssh-broker.ts` |
| POST | `/admin/ssh/requests/:id/shorten` | `server/ssh-broker.ts` |
| GET | `/admin/ssh/targets` | `server/ssh-broker.ts` |
| POST | `/admin/ssh/targets` | `server/ssh-broker.ts` |
| DELETE | `/admin/ssh/targets/:id` | `server/ssh-broker.ts` |
| POST | `/admin/ssh/targets/:id` | `server/ssh-broker.ts` |
| POST | `/admin/ssh/targets/:id/allowances` | `server/ssh-broker.ts` |
| DELETE | `/admin/ssh/targets/:id/allowances/:grant` | `server/ssh-broker.ts` |
| POST | `/admin/ssh/targets/:id/list-key` | `server/ssh-broker.ts` |
| POST | `/admin/switch` | `server/service.ts` |
| GET | `/admin/team-overview` | `server/service.ts` |
| GET | `/admin/updates` | `server/service.ts` |
| POST | `/admin/updates/upgrade` | `server/service.ts` |
| POST | `/admin/webhooks` | `server/inbound.ts` |
| DELETE | `/admin/webhooks/:id` | `server/inbound.ts` |
| GET | `/admin/webhooks/:id/events` | `server/inbound.ts` |
| GET | `/admin/workspace` | `server/service.ts` |
| POST | `/admin/workspaces` | `server/service.ts` |
| POST | `/admin/workspaces/:id` | `server/service.ts` |
| POST | `/admin/workspaces/order` | `server/service.ts` |
| GET | `/auth/:provider/callback` | `server/console-auth.ts` |
| POST | `/auth/:provider/start` | `server/console-auth.ts` |
| POST | `/auth/passkey/begin` | `server/passkeys.ts` |
| POST | `/auth/passkey/finish` | `server/passkeys.ts` |
| POST | `/auth/password` | `server/console-auth.ts` |
| POST | `/auth/reset/begin` | `server/recovery.ts` |
| POST | `/auth/reset/confirm` | `server/recovery.ts` |
| POST | `/auth/reset/finish` | `server/recovery.ts` |
| POST | `/auth/setup` | `server/console-auth.ts` |
| POST | `/auth/setup-code` | `server/console-auth.ts` |
| GET | `/auth/status` | `server/console-auth.ts` |
| GET | `/delegate` | `server/delegation.ts` |
| GET | `/delegate/confirm` | `server/delegation.ts` |
| POST | `/delegate/confirm` | `server/delegation.ts` |
| POST | `/delegate/exchange` | `server/delegation.ts` |
| POST | `/delegate/status` | `server/delegation.ts` |
| GET | `/health` | `server/service.ts` |
| POST | `/hooks/:id` | `server/inbound.ts` |
| GET | `/oauth/google/callback` | `server/service.ts` |
| GET | `/oauth/mcp/callback` | `server/remote-mcp.ts` |
| GET | `/oauth/mcp/client.json` | `server/remote-mcp.ts` |
| GET | `/oauth/notion/callback` | `server/service.ts` |
| GET | `/oidc/authorize` | `server/oidc.ts` |
| GET | `/oidc/confirm` | `server/oidc.ts` |
| POST | `/oidc/confirm` | `server/oidc.ts` |
| GET | `/oidc/jwks` | `server/oidc.ts` |
| POST | `/oidc/pair/claim` | `server/oidc-pairing.ts` |
| POST | `/oidc/pair/finalize` | `server/oidc-pairing.ts` |
| POST | `/oidc/token` | `server/oidc.ts` |
| GET | `/oidc/userinfo` | `server/oidc.ts` |
| GET | `/profile` | `server/console-auth.ts` |
| DELETE | `/profile/:method` | `server/console-auth.ts` |
| GET | `/profile/passkeys` | `server/passkeys.ts` |
| DELETE | `/profile/passkeys/:id` | `server/passkeys.ts` |
| POST | `/profile/passkeys/approve` | `server/passkeys.ts` |
| POST | `/profile/passkeys/begin` | `server/passkeys.ts` |
| POST | `/profile/passkeys/finish` | `server/passkeys.ts` |
| POST | `/profile/passkeys/name` | `server/passkeys.ts` |
| GET | `/profile/passkeys/ready` | `server/passkeys.ts` |
| POST | `/profile/password` | `server/console-auth.ts` |
| POST | `/profile/username` | `server/console-auth.ts` |
| GET | `/profile/vault` | `server/personal-vault.ts` |
| POST | `/profile/vault` | `server/personal-vault.ts` |
| POST | `/profile/vault/deposits` | `server/personal-vault.ts` |
| GET | `/profile/vault/devices` | `server/vault-devices.ts` |
| POST | `/profile/vault/devices` | `server/vault-devices.ts` |
| DELETE | `/profile/vault/devices/:id` | `server/vault-devices.ts` |
| POST | `/profile/vault/items` | `server/personal-vault.ts` |
| DELETE | `/profile/vault/items/:id` | `server/personal-vault.ts` |
| GET | `/profile/vault/read` | `server/read-shares.ts` |
| POST | `/profile/vault/read` | `server/read-shares.ts` |
| DELETE | `/profile/vault/read/:id` | `server/read-shares.ts` |
| GET | `/profile/vault/read/:id` | `server/read-shares.ts` |
| GET | `/profile/vault/read/groups` | `server/read-shares.ts` |
| POST | `/profile/vault/read/groups` | `server/read-shares.ts` |
| DELETE | `/profile/vault/read/groups/:id` | `server/read-shares.ts` |
| POST | `/profile/vault/read/groups/:id/share` | `server/read-shares.ts` |
| GET | `/profile/vault/read/identity` | `server/read-shares.ts` |
| POST | `/profile/vault/read/identity` | `server/read-shares.ts` |
| GET | `/profile/vault/read/recipient/:profile` | `server/read-shares.ts` |
| POST | `/profile/vault/upgrade` | `server/private-migration.ts` |
| POST | `/profile/vault/upgrade/:id/commit` | `server/private-migration.ts` |
| POST | `/profile/vault/upgrade/:id/item` | `server/private-migration.ts` |
| GET | `/v1/activity` | `server/service.ts` |
| GET | `/v1/apis` | `server/http-api-calls.ts` |
| POST | `/v1/apis/:id/calls` | `server/http-api-calls.ts` |
| GET | `/v1/approvals` | `server/service.ts` |
| GET | `/v1/artifacts/:id` | `server/service.ts` |
| POST | `/v1/bundles` | `server/bundles.ts` |
| GET | `/v1/capabilities` | `server/service.ts` |
| POST | `/v1/chat/completions` | `server/service.ts` |
| GET | `/v1/connections` | `server/service.ts` |
| POST | `/v1/connections/:id/availability` | `server/service.ts` |
| POST | `/v1/connections/deposits` | `server/deposits.ts` |
| GET | `/v1/connections/deposits/:id` | `server/deposits.ts` |
| POST | `/v1/delegation/check` | `server/delegation.ts` |
| POST | `/v1/device/authorizations` | `server/service.ts` |
| POST | `/v1/device/revoke` | `server/service.ts` |
| POST | `/v1/device/token` | `server/service.ts` |
| POST | `/v1/device/token/refresh` | `server/service.ts` |
| POST | `/v1/embeddings` | `server/service.ts` |
| POST | `/v1/gemini/references` | `server/service.ts` |
| GET | `/v1/github/receipts` | `server/keymaster.ts` |
| GET | `/v1/github/topology` | `server/keymaster.ts` |
| POST | `/v1/hosts/enroll` | `server/hosts.ts` |
| POST | `/v1/hosts/enrollments` | `server/hosts.ts` |
| POST | `/v1/hosts/enrollments/:id/status` | `server/hosts.ts` |
| POST | `/v1/hosts/fleet-enroll` | `server/hosts.ts` |
| GET | `/v1/hosts/self` | `server/hosts.ts` |
| POST | `/v1/hubspot/issue-assets` | `server/service.ts` |
| GET | `/v1/hubspot/issues/:id` | `server/service.ts` |
| POST | `/v1/mcp/access-requests` | `server/remote-mcp.ts` |
| POST | `/v1/mcp/calls` | `server/remote-mcp.ts` |
| GET | `/v1/mcp/tools` | `server/remote-mcp.ts` |
| POST | `/v1/messages` | `server/service.ts` |
| GET | `/v1/models` | `server/service.ts` |
| GET | `/v1/openapi.json` | `server/service.ts` |
| POST | `/v1/operations/:operation` | `server/service.ts` |
| POST | `/v1/operations/github.checks.read::invoke` | `server/keymaster.ts` |
| POST | `/v1/operations/github.contents.read::invoke` | `server/keymaster.ts` |
| POST | `/v1/operations/github.fork.sync::invoke` | `server/keymaster.ts` |
| POST | `/v1/operations/github.git.publish::invoke` | `server/keymaster.ts` |
| POST | `/v1/operations/github.git.reconcile::invoke` | `server/keymaster.ts` |
| POST | `/v1/operations/github.intent.resolve::invoke` | `server/keymaster.ts` |
| POST | `/v1/operations/github.pr.list::invoke` | `server/keymaster.ts` |
| POST | `/v1/operations/github.pr.open::invoke` | `server/keymaster.ts` |
| POST | `/v1/operations/github.pr.read::invoke` | `server/keymaster.ts` |
| POST | `/v1/operations/github.pr.update::invoke` | `server/keymaster.ts` |
| POST | `/v1/operations/github.ref.read::invoke` | `server/keymaster.ts` |
| POST | `/v1/operations/stored_secret.call::invoke` | `server/service.ts` |
| GET | `/v1/origin` | `server/hosts.ts` |
| POST | `/v1/secrets/requests` | `server/secret-access.ts` |
| POST | `/v1/secrets/requests/:id/issue` | `server/secret-access.ts` |
| POST | `/v1/secrets/requests/:id/receipt` | `server/secret-access.ts` |
| POST | `/v1/secrets/requests/:id/release` | `server/secret-access.ts` |
| POST | `/v1/secrets/requests/:id/sign` | `server/secret-access.ts` |
| POST | `/v1/secrets/requests/:id/status` | `server/secret-access.ts` |
| GET | `/v1/session` | `server/service.ts` |
| POST | `/v1/ssh/keeper/poll` | `server/ssh-broker.ts` |
| POST | `/v1/ssh/keeper/report` | `server/ssh-broker.ts` |
| POST | `/v1/ssh/requests` | `server/ssh-broker.ts` |
| GET | `/v1/ssh/requests/:id` | `server/ssh-broker.ts` |
| POST | `/v1/ssh/requests/:id` | `server/ssh-broker.ts` |
| GET | `/v1/ssh/targets` | `server/ssh-broker.ts` |
| POST | `/v1/vault/deposits` | `server/personal-vault.ts` |
| GET | `/v1/whoami` | `server/service.ts` |
| POST | `/v1/youtube/uploads:relay` | `server/service.ts` |

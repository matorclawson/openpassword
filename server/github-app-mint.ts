import { createSign } from 'node:crypto'
import { z } from 'zod'

// A short-lived, read-only GitHub token for one owner, minted from a GitHub App's own key (GITHUB-READ-GRANT-GAP r3, r7).
// The App is registered once with exactly these permissions; the broker still checks, so a wider App or installation is refused
// rather than trusted.
export const mintPermissions = {
  checks: 'read',
  contents: 'read',
  metadata: 'read',
  pull_requests: 'read',
  statuses: 'read',
} as const

// What went wrong, in the classes the command's exit codes are made from.
export type MintFailureCode =
  | 'owner_not_allowed' // the owner is not on the list of owners this App's key may make tokens for
  | 'installation_missing' // no usable installation of the App for that owner
  | 'permissions_differ' // the installation or the token would carry more or less than the read-only set
  | 'denied' // GitHub says the App's own credential is not accepted or not permitted (401, 403)
  | 'refused' // GitHub refused the request for another reason
  | 'unreachable' // GitHub could not be reached in time
  | 'malformed' // GitHub's answer was not what it documents
export class MintFailure extends Error {
  constructor(
    readonly code: MintFailureCode,
    message: string,
  ) {
    super(message)
  }
}

const ownerName = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
// The owners a token may be made for, set by the workspace owner with the key (a registered App can be installed by anyone;
// only these are served). Without a list the credential is not usable.
export const mintOwners = z.array(z.string().regex(ownerName)).min(1).max(20)
const appCredential = z
  .object({ app_id: z.string().regex(/^\d+$/), private_key: z.string().min(1), owners: mintOwners })
  .strict()
const installations = z.array(
  z.object({
    id: z.number().int().positive(),
    account: z.object({ login: z.string().min(1) }).nullable(),
    suspended_at: z.string().nullable().optional(),
    permissions: z.record(z.string(), z.string()),
  }),
)
const minted = z.object({
  token: z.string().min(1),
  expires_at: z.string().min(1),
  permissions: z.record(z.string(), z.string()),
})
const same = (a: Record<string, string>, b: Record<string, string>) => {
  const ka = Object.keys(a).sort(),
    kb = Object.keys(b).sort()
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k])
}

export async function mintReadToken(
  stored: string,
  owner: string,
  send: typeof fetch,
  now: () => number = Date.now,
): Promise<{ token: string; expires_at: string }> {
  if (!ownerName.test(owner)) throw new MintFailure('installation_missing', 'Not a GitHub owner name')
  let app: z.infer<typeof appCredential>
  try {
    app = appCredential.parse(JSON.parse(stored))
  } catch {
    throw new MintFailure('malformed', 'The stored App credential is not {app_id, private_key, owners}')
  }
  // Before anything is sent: an owner that is not on the list never reaches GitHub, whatever is installed there.
  if (!app.owners.some((o) => o.toLowerCase() === owner.toLowerCase()))
    throw new MintFailure('owner_not_allowed', 'That owner is not one this GitHub App may make tokens for')
  const time = Math.floor(now() / 1000),
    enc = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url'),
    unsigned = enc({ alg: 'RS256', typ: 'JWT' }) + '.' + enc({ iat: time - 60, exp: time + 540, iss: app.app_id })
  let jwt: string
  try {
    jwt = unsigned + '.' + createSign('RSA-SHA256').update(unsigned).sign(app.private_key, 'base64url')
  } catch {
    throw new MintFailure('malformed', 'The stored App key cannot sign')
  }
  const headers = {
    Authorization: 'Bearer ' + jwt,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'OpenPassword/0.1',
  }
  // The answer is read as text with a cap, so a hostile or broken server cannot make the broker hold a huge body.
  const call = async (url: string, init: RequestInit) => {
    let res: Response
    try {
      res = await send(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15000) })
    } catch {
      throw new MintFailure('unreachable', 'GitHub could not be reached')
    }
    if (!res.ok) {
      await res.body?.cancel()
      throw new MintFailure(res.status === 401 || res.status === 403 ? 'denied' : 'refused', 'GitHub refused the request (' + res.status + ')')
    }
    const text = await res.text()
    if (text.length > 1_000_000) throw new MintFailure('malformed', 'GitHub answered with too much')
    try {
      return JSON.parse(text) as unknown
    } catch {
      throw new MintFailure('malformed', 'GitHub did not answer with JSON')
    }
  }
  let found: z.infer<typeof installations>[number] | undefined
  for (let page = 1; page <= 5 && !found; page++) {
    const body = await call('https://api.github.com/app/installations?per_page=100&page=' + page, { method: 'GET', headers })
    const parsed = installations.safeParse(body)
    if (!parsed.success) throw new MintFailure('malformed', 'GitHub listed installations in an unexpected shape')
    found = parsed.data.find((i) => i.account?.login.toLowerCase() === owner.toLowerCase())
    if (parsed.data.length < 100) break
  }
  if (!found || found.suspended_at) throw new MintFailure('installation_missing', 'This App is not installed for that owner')
  if (!same(found.permissions, mintPermissions))
    throw new MintFailure('permissions_differ', 'The installation does not hold exactly the read-only permissions')
  const body = await call('https://api.github.com/app/installations/' + found.id + '/access_tokens', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: mintPermissions }),
  })
  const result = minted.safeParse(body)
  if (!result.success) throw new MintFailure('malformed', 'GitHub minted a token in an unexpected shape')
  if (!same(result.data.permissions, mintPermissions))
    throw new MintFailure('permissions_differ', 'GitHub minted a token with other permissions than asked')
  const expires = Date.parse(result.data.expires_at)
  if (!Number.isFinite(expires) || expires <= now() || expires > now() + 70 * 60000)
    throw new MintFailure('malformed', 'The token does not expire within the hour GitHub documents')
  return { token: result.data.token, expires_at: new Date(expires).toISOString() }
}

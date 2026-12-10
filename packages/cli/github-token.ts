// `openpassword github token --owner OWNER`: a read-only GitHub token for one owner, made by the broker (github.token.mint)
// and printed as exactly one JSON line, {"token":"…","expires_at":"…"}, so a program can read it from a pipe and nothing else
// is on stdout. A failure prints nothing on stdout and one line on stderr, and the exit code says which kind:
//   0 ok | 2 usage | 10 not granted yet (the owner has not approved) | 11 revoked or not permitted
//   12 the App is not installed for that owner | 13 the broker is updating (stderr says "retry-after N")
//   14 the broker could not be reached | 15 an answer that is not what the broker documents | 1 anything else
// Never the token, and never a key, in a message.
import { randomUUID } from 'node:crypto'

export const githubTokenUsage = 'Usage: openpassword github token --owner OWNER'
export const githubTokenExit = {
  ok: 0,
  other: 1,
  usage: 2,
  notGrantedYet: 10,
  notPermitted: 11,
  noInstallation: 12,
  updating: 13,
  unreachable: 14,
  malformed: 15,
} as const
const mintOperation = 'github.token.mint'
const ownerName = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const rfc3339 = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/

type Minting = {
  request<T>(path: string): Promise<T>
  invoke(
    connection_id: string,
    operation_id: string,
    args: Record<string, unknown>,
    idempotency_key: string,
    expect?: { external_identity: string; connection_revision: string },
  ): Promise<unknown>
}
export type GithubTokenDeps = {
  // The client for this profile's agent access (its tokens, and the computer's proof signed for each call).
  client: () => Promise<Minting>
  out: (text: string) => void
  err: (text: string) => void
}

// The owner named on the command line, or undefined when the arguments are not exactly `token --owner OWNER`.
export function parseGithubToken(args: string[]): string | undefined {
  if (args[0] !== 'token') return undefined
  let owner: string | undefined
  if (args.length === 3 && args[1] === '--owner') owner = args[2]
  else if (args.length === 2 && args[1].startsWith('--owner=')) owner = args[1].slice('--owner='.length)
  return owner !== undefined && ownerName.test(owner) ? owner : undefined
}

// What an error from the broker or the network means for the exit code.
function classify(e: unknown): { code: number; message: string } {
  const { status, code } = e as { status?: number; code?: string }
  if (typeof status !== 'number') return { code: githubTokenExit.unreachable, message: 'The broker could not be reached' }
  if (status === 428) return { code: githubTokenExit.notGrantedYet, message: 'Not granted yet: the owner has not approved this access' }
  if (status === 401 || status === 403) return { code: githubTokenExit.notPermitted, message: 'Not permitted: this access was revoked or does not allow a GitHub token' }
  if (status === 503 && code === 'broker_updating') return { code: githubTokenExit.updating, message: 'The broker is updating; retry-after 30' }
  return { code: githubTokenExit.other, message: 'The broker refused the request (' + status + ')' }
}
const fromAnswerCode: Record<string, { code: number; message: string }> = {
  GITHUB_INSTALLATION_MISSING: { code: githubTokenExit.noInstallation, message: 'The GitHub App is not installed for that owner' },
  GITHUB_NOT_PERMITTED: { code: githubTokenExit.notPermitted, message: 'Not permitted: GitHub does not allow this App to give a read-only token for that owner' },
  PROVIDER_UNREACHABLE: { code: githubTokenExit.unreachable, message: 'The broker could not reach GitHub' },
  PROVIDER_MALFORMED: { code: githubTokenExit.malformed, message: 'GitHub answered in a way the broker could not use' },
}

// Returns the exit code; writes the one line on success, or the one line of explanation on failure.
export async function githubToken(args: string[], deps: GithubTokenDeps): Promise<number> {
  const owner = parseGithubToken(args)
  if (owner === undefined) {
    deps.err(githubTokenUsage + '\n')
    return githubTokenExit.usage
  }
  const fail = (f: { code: number; message: string }) => {
    deps.err(f.message + '\n')
    return f.code
  }
  let answer: { status?: unknown; result?: { token?: unknown; expires_at?: unknown }; normalized_error?: { code?: unknown } }
  let client: Minting
  try {
    client = await deps.client()
  } catch (e) {
    // Before anything is asked: not paired, no tokens. An HTTP answer is read as one; anything else says what it says.
    if (typeof (e as { status?: number }).status === 'number') return fail(classify(e))
    return fail({ code: githubTokenExit.other, message: e instanceof Error && e.message ? e.message : 'This computer could not start the request' })
  }
  try {
    const caps = await client.request<{
      connection_id?: unknown
      connection_revision?: unknown
      external_identity?: unknown
      operations?: unknown
    }>('/v1/capabilities')
    // A shape that is not the documented one is told as such, not taken for a broken network.
    if (
      typeof caps?.connection_id !== 'string' ||
      typeof caps.connection_revision !== 'string' ||
      typeof caps.external_identity !== 'string' ||
      !Array.isArray(caps.operations)
    )
      return fail({ code: githubTokenExit.malformed, message: 'The broker answered in a way this command does not understand' })
    if (!caps.operations.some((op) => (op as { id?: unknown })?.id === mintOperation))
      return fail({ code: githubTokenExit.notPermitted, message: 'Not permitted: this access does not name ' + mintOperation })
    const expect = { external_identity: caps.external_identity, connection_revision: caps.connection_revision }
    answer = (await client.invoke(caps.connection_id, mintOperation, { owner }, randomUUID(), expect)) as typeof answer
  } catch (e) {
    return fail(classify(e))
  }
  if (answer?.status === 'approval_required')
    return fail({ code: githubTokenExit.notGrantedYet, message: 'Not granted yet: the owner has not approved this access' })
  if (answer?.status === 'failed_safe' || answer?.status === 'refused') {
    const named = typeof answer.normalized_error?.code === 'string' ? fromAnswerCode[answer.normalized_error.code] : undefined
    return fail(named ?? { code: githubTokenExit.other, message: 'The broker did not make a token' })
  }
  const token = answer?.result?.token,
    expires = answer?.result?.expires_at
  if (answer?.status !== 'confirmed' || typeof token !== 'string' || !token || typeof expires !== 'string' || !rfc3339.test(expires) || !Number.isFinite(Date.parse(expires)))
    return fail({ code: githubTokenExit.malformed, message: 'The broker answered in a way this command does not understand' })
  deps.out(JSON.stringify({ token, expires_at: expires }) + '\n')
  return githubTokenExit.ok
}

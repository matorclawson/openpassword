import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { githubToken, githubTokenExit, parseGithubToken } from '../packages/cli/github-token.ts'

const TOKEN = 'ghs_example_minted_token_value_0123456789'
const END = '2026-12-10T13:00:00.000Z'
const caps = { connection_id: 'con_1', connection_revision: '3', external_identity: 'app-4242', operations: [{ id: 'github.token.mint' }] }
const httpError = (status: number, code?: string) => Object.assign(new Error('Broker returned ' + status), { status, ...(code ? { code } : {}) })

// Runs the command against a client that answers as told, and keeps what it wrote.
async function run(args: string[], opts: { caps?: unknown | Error; answer?: unknown | Error; client?: Error } = {}) {
  const out: string[] = [],
    err: string[] = [],
    calls: { connection: string; operation: string; args: unknown; key: string; expect: unknown }[] = []
  const code = await githubToken(args, {
    client: async () => {
      if (opts.client) throw opts.client
      return {
        request: async () => {
          if (opts.caps instanceof Error) throw opts.caps
          return (opts.caps ?? caps) as never
        },
        invoke: async (connection, operation, a, key, expect) => {
          calls.push({ connection, operation, args: a, key, expect })
          if (opts.answer instanceof Error) throw opts.answer
          return opts.answer ?? { status: 'confirmed', result: { owner: 'matorclawson', expires_at: END, token: TOKEN } }
        },
      }
    },
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
  })
  return { code, out: out.join(''), err: err.join(''), calls }
}
const owner = ['token', '--owner', 'matorclawson']

test('it prints exactly one JSON line with the token and its end, and asks for that owner with a fresh key', async () => {
  const a = await run(owner)
  assert.equal(a.code, 0)
  assert.equal(a.out, JSON.stringify({ token: TOKEN, expires_at: END }) + '\n')
  assert.equal(a.err, '')
  assert.deepEqual(a.calls[0].args, { owner: 'matorclawson' })
  assert.deepEqual(a.calls[0].expect, { external_identity: 'app-4242', connection_revision: '3' })
  assert.equal(a.calls[0].connection, 'con_1')
  assert.equal(a.calls[0].operation, 'github.token.mint')
  const b = await run(['token', '--owner=matorclawson'])
  assert.equal(b.code, 0)
  assert.notEqual(a.calls[0].key, (await run(owner)).calls[0].key)
})

test('arguments that are not exactly token --owner OWNER are usage, nothing is asked and nothing is printed', async () => {
  for (const args of [[], ['token'], ['token', '--owner'], ['token', '--owner', '../x'], ['token', '--owner', 'a b'], ['token', '--owner', 'a', 'b'], ['token', '--repo', 'a'], ['mint', '--owner', 'a'], ['token', '--owner=']]) {
    const r = await run(args)
    assert.equal(r.code, githubTokenExit.usage, JSON.stringify(args))
    assert.equal(r.out, '')
    assert.match(r.err, /Usage: openpassword github token --owner OWNER\n$/)
    assert.equal(r.calls.length, 0)
  }
  assert.equal(parseGithubToken(owner), 'matorclawson')
})

test('each way it can fail has its own exit code, prints nothing on stdout, and one line on stderr without the token', async () => {
  const cases: [string, Parameters<typeof run>[1], number][] = [
    ['the owner has not approved (428)', { answer: httpError(428) }, 10],
    ['approval required in the answer', { answer: { status: 'approval_required' } }, 10],
    ['revoked (403)', { answer: httpError(403) }, 11],
    ['unauthorised (401)', { caps: httpError(401) }, 11],
    ['the access does not name the operation', { caps: { ...caps, operations: [{ id: 'github.repos.list' }] } }, 11],
    ['GitHub does not allow it', { answer: { status: 'failed_safe', normalized_error: { code: 'GITHUB_NOT_PERMITTED' } } }, 11],
    ['no installation for the owner', { answer: { status: 'failed_safe', normalized_error: { code: 'GITHUB_INSTALLATION_MISSING' } } }, 12],
    ['the broker is updating', { answer: httpError(503, 'broker_updating') }, 13],
    ['the broker cannot be reached', { answer: new TypeError('fetch failed') }, 14],
    ['the broker cannot reach GitHub', { answer: { status: 'failed_safe', normalized_error: { code: 'PROVIDER_UNREACHABLE' } } }, 14],
    ['GitHub answered oddly', { answer: { status: 'failed_safe', normalized_error: { code: 'PROVIDER_MALFORMED' } } }, 15],
    ['a capabilities answer with operations that are not a list', { caps: { ...caps, operations: 'many' } }, 15],
    ['a capabilities answer without a connection', { caps: { ...caps, connection_id: undefined } }, 15],
    ['a capabilities answer without a revision', { caps: { ...caps, connection_revision: 3 } }, 15],
    ['a capabilities answer without an identity', { caps: { ...caps, external_identity: undefined } }, 15],
    ['a confirmed answer with no token', { answer: { status: 'confirmed', result: { expires_at: END } } }, 15],
    ['a confirmed answer with an empty token', { answer: { status: 'confirmed', result: { token: '', expires_at: END } } }, 15],
    ['a confirmed answer with a bad end time', { answer: { status: 'confirmed', result: { token: TOKEN, expires_at: 'tomorrow' } } }, 15],
    ['an answer that is not one we know', { answer: { status: 'ambiguous' } }, 15],
    ['another refusal (500)', { answer: httpError(500) }, 1],
    ['a refusal GitHub gave', { answer: { status: 'failed_safe', normalized_error: { code: 'REQUEST_REFUSED' } } }, 1],
    ['not paired yet', { client: new Error('Run openpassword connect first') }, 1],
  ]
  for (const [what, opts, expected] of cases) {
    const r = await run(owner, opts)
    assert.equal(r.code, expected, what)
    assert.equal(r.out, '', what + ': nothing on stdout')
    assert.match(r.err, /^[^\n]+\n$/, what + ': one line')
    assert.doesNotMatch(r.err, new RegExp(TOKEN), what)
  }
  assert.match((await run(owner, { answer: httpError(503, 'broker_updating') })).err, /retry-after \d+/)
  assert.match((await run(owner, { client: new Error('Run openpassword connect first') })).err, /connect first/)
})

test('the built command is wired in: bad arguments are usage with nothing on stdout', () => {
  for (const args of [['github', 'token'], ['github', 'token', '--owner', '../x']]) {
    const r = spawnSync(process.execPath, ['packages/cli/dist/index.js', ...args], { encoding: 'utf8', env: { ...process.env, OPENPASSWORD_BROKER: 'http://127.0.0.1:9' } })
    assert.equal(r.status, 2, args.join(' ') + ' ' + r.stderr)
    assert.equal(r.stdout, '')
    assert.match(r.stderr, /Usage: openpassword github token --owner OWNER/)
  }
})

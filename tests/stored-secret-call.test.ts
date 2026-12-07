import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { connect } from 'node:net'
import { buildRequest, callPolicy } from '../packages/connectors/index.ts'
import { service } from '../server/service.ts'
import { privateAddress } from '../server/egress.ts'
import { authenticator } from './authenticator.ts'

// Synthetic key and service only.
const key = 'example-stored-key-0123456789abcdef'
const op = 'stored_secret.call'
const origin = 'https://api.example.com'
const policy = {
  origin,
  header: 'Authorization',
  prefix: 'Bearer ',
  methods: ['GET', 'POST'],
  paths: ['/v1/voices', '/v1/speech'],
  headers: ['x-trace', 'x-note'],
}
// A public address, given only as the fake resolver's answer: the transport is a fake, so nothing is ever sent to it.
const publicAddress = '93.184.215.14'
const tokenFile = (dir: string) => join(dir, readdirSync(dir).find((f) => f.endsWith('.token'))!)
type Sent = { url: string; method: string; headers: Headers; body: Buffer; redirect: string }

async function broker(
  t: { after: (fn: () => Promise<void>) => void },
  privateHosts = '',
  limits: { grantPerMinute?: number } = {},
  options: { passkey?: boolean } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'op-stored-secret-'))
  const sent: Sent[] = []
  let answer: () => Response = () => Response.json({ ok: true })
  // Names are answered here, never by DNS: by default with a public address that is never contacted.
  let resolved: { address: string; family: number }[] = [{ address: publicAddress, family: 4 }]
  const looked: string[] = []
  // A test may hold the next lookup open, to change things while the call is resolving.
  let pause: { reached: () => void; wait: Promise<void> } | undefined
  const api = service(
    dir,
    undefined,
    async (u, init) => {
      sent.push({
        url: String(u),
        method: String(init?.method ?? 'GET'),
        headers: new Headers(init?.headers),
        body: init?.body ? Buffer.from(init.body as unknown as Uint8Array) : Buffer.alloc(0),
        redirect: String(init?.redirect),
      })
      return answer()
    },
    undefined,
    undefined,
    {
      lookup: async (host: string) => {
        looked.push(host)
        const held = pause
        pause = undefined
        if (held) {
          held.reached()
          await held.wait
        }
        return resolved
      },
      secretCallPrivateHosts: privateHosts,
      ...limits,
    },
  )
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  // Every answer the broker gives is kept, to show the key is in none of them.
  const answers: string[] = []
  // Once a passkey is enrolled every console change asks for it: the answer is given and the change sent again.
  let passkey: ReturnType<typeof authenticator> | undefined
  const send = async (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
    headers: Record<string, string> = {},
  ) => {
    let res = await api.inject({ method, url, payload, headers })
    if (res.statusCode === 428 && passkey) {
      const { id, options } = res.json().approval
      const proof = await api.inject({
        method: 'POST',
        url: '/profile/passkeys/approve',
        payload: { id, response: passkey.assert(options.challenge) },
        headers: { cookie: headers.cookie ?? '' },
      })
      assert.equal(proof.statusCode, 200, proof.body)
      res = await api.inject({
        method,
        url,
        payload,
        headers: { ...headers, 'openpassword-approval': String(proof.json().proof) },
      })
    }
    answers.push(res.body)
    return res
  }
  const enroll = () => {
    const made = authenticator('example-credential')
    const db = new DatabaseSync(join(dir, 'vault.sqlite'))
    db.prepare('INSERT INTO passkeys VALUES(?,?,?,?,?,?)').run(made.id, 'owner', 'handle', made.cose, 0, 'fixture')
    db.close()
    passkey = made
  }
  const login = await send('POST', '/admin/login', { token: readFileSync(tokenFile(dir), 'utf8') })
  const h = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const connection = (
    await send(
      'POST',
      '/admin/connections',
      { provider: 'stored_secret', label: 'Speech service', external_identity: 'speech-1', secret: key },
      h,
    )
  ).json().connection_id as string
  const g = (
    await send('POST', '/admin/grants', { label: 'Narrator', connection_id: connection, operations: [op], hours: 1 }, h)
  ).json()
  assert.equal(typeof g.access_token, 'string')
  if (options.passkey !== false) enroll()
  const agent = { 'openpassword-protocol-version': '1', authorization: 'Bearer ' + g.access_token }
  const call = (args: object, idempotency_key: string, connection_id = connection, operation_id = op) =>
    send(
      'POST',
      '/v1/operations/' + operation_id + ':invoke',
      { connection_id, operation_id, arguments: args, idempotency_key },
      agent,
    )
  const setPolicy = (value: object) => send('PUT', '/admin/connections/' + connection + '/call-policy', value, h)
  const workspace = async () => (await send('GET', '/admin/workspace', undefined, h)).json()
  const revision = async () =>
    (await workspace()).connections.find((c: { id: string }) => c.id === connection).revision as number
  return {
    api,
    enroll,
    dir,
    sent,
    looked,
    token: String(g.access_token),
    grantId: String(g.device_id),
    pauseLookup: () => {
      let reached = () => {},
        release = () => {}
      const arrived = new Promise<void>((done) => {
        reached = () => done()
      })
      const wait = new Promise<void>((done) => {
        release = () => done()
      })
      pause = { reached, wait }
      return { arrived, release }
    },
    resolve: (to: { address: string; family: number }[]) => {
      resolved = to
    },
    answers,
    h,
    agent,
    connection,
    send,
    call,
    setPolicy,
    workspace,
    revision,
    answer: (fn: () => Response) => {
      answer = fn
    },
  }
}

test('a call policy is https only, names plain path prefixes and never puts the key in a caller header', async (t) => {
  const b = await broker(t)
  for (const bad of [
    { ...policy, origin: 'http://api.example.com' },
    { ...policy, origin: 'https://api.example.com/v1' },
    { ...policy, origin: 'https://user:pass@api.example.com' },
    { ...policy, origin: 'https://api.example.com/' },
    { ...policy, paths: ['/v1/../admin'] },
    { ...policy, paths: ['/v1//voices'] },
    { ...policy, paths: ['/v1/%2e%2e/admin'] },
    { ...policy, paths: ['v1/voices'] },
    { ...policy, paths: [] },
    { ...policy, paths: Array.from({ length: 21 }, (_, i) => '/p' + i) },
    { ...policy, header: 'Content-Type' },
    { ...policy, header: 'Host' },
    { ...policy, header: 'Bad Header' },
    { ...policy, methods: ['HEAD'] },
    { ...policy, max_request_bytes: 10 * 1048576 + 1 },
    { ...policy, max_response_bytes: 50 * 1048576 + 1 },
    { ...policy, url: 'https://elsewhere.example.com' },
  ])
    assert.equal((await b.setPolicy(bad)).statusCode, 422, JSON.stringify(bad))
  const set = await b.setPolicy(policy)
  assert.equal(set.statusCode, 200, set.body)
  assert.equal(set.json().policy.max_request_bytes, 1048576)
  assert.equal(set.json().policy.max_response_bytes, 10 * 1048576)
  // A policy belongs only to a stored secret.
  const other = (
    await b.send(
      'POST',
      '/admin/connections',
      { provider: 'github_read', label: 'Code', external_identity: 'octo', secret: 'example-token' },
      b.h,
    )
  ).json().connection_id
  assert.equal((await b.send('PUT', '/admin/connections/' + other + '/call-policy', policy, b.h)).statusCode, 422)
  // The connector refuses a caller header that is the key's own, in any case.
  const parsed = callPolicy.parse({ ...policy, header: 'xi-api-key', prefix: '' })
  assert.throws(() =>
    buildRequest('stored_secret', op, { method: 'GET', path: '/v1/voices', headers: { 'XI-API-KEY': 'x' } }, key, undefined, parsed),
  )
  const built = buildRequest('stored_secret', op, { method: 'GET', path: '/v1/voices' }, key, undefined, parsed)
  assert.equal((built.init.headers as Record<string, string>)['xi-api-key'], key)
  assert.equal(built.url.href.includes(key), false)
  assert.throws(() => buildRequest('stored_secret', op, { method: 'GET', path: '/v1/voices' }, key))
})

test('without a policy the call is refused, and a grant without the operation cannot make it', async (t) => {
  const b = await broker(t)
  const none = await b.call({ method: 'GET', path: '/v1/voices' }, 'no-policy-1')
  assert.equal(none.statusCode, 409)
  assert.match(none.json().detail, /call policy/)
  assert.equal(b.sent.length, 0)
  assert.equal((await b.setPolicy(policy)).statusCode, 200)
  // A grant for another connection cannot name this operation or this connection.
  const other = (
    await b.send(
      'POST',
      '/admin/connections',
      { provider: 'github_read', label: 'Code', external_identity: 'octo', secret: 'example-token' },
      b.h,
    )
  ).json().connection_id
  const g = (
    await b.send(
      'POST',
      '/admin/grants',
      { label: 'Reader', connection_id: other, operations: ['github.user.get'], hours: 1 },
      b.h,
    )
  ).json()
  const outside = await b.send(
    'POST',
    '/v1/operations/' + op + ':invoke',
    { connection_id: other, operation_id: op, arguments: { method: 'GET', path: '/v1/voices' }, idempotency_key: 'outside-1' },
    { 'openpassword-protocol-version': '1', authorization: 'Bearer ' + g.access_token },
  )
  assert.equal(outside.statusCode, 403)
  const crossed = await b.send(
    'POST',
    '/v1/operations/' + op + ':invoke',
    { connection_id: b.connection, operation_id: op, arguments: { method: 'GET', path: '/v1/voices' }, idempotency_key: 'outside-2' },
    { 'openpassword-protocol-version': '1', authorization: 'Bearer ' + g.access_token },
  )
  assert.equal(crossed.statusCode, 403)
  assert.equal(b.sent.length, 0)
})

test('a GET goes out at once with the key only in its header, and the answer comes back', async (t) => {
  const b = await broker(t)
  assert.equal((await b.setPolicy(policy)).statusCode, 200)
  b.answer(
    () =>
      new Response('{"voices":["calm"]}', {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-request-id': 'req-1', 'set-cookie': 'session=example' },
      }),
  )
  const res = await b.call(
    { method: 'GET', path: '/v1/voices/calm', query: { page: '1' }, headers: { accept: 'application/json', 'x-trace': 't-1' } },
    'get-1',
  )
  assert.equal(res.statusCode, 200, res.body)
  const out = res.json()
  assert.equal(out.status, 'confirmed')
  assert.equal(out.result.status, 200)
  assert.equal(Buffer.from(out.result.body_base64, 'base64').toString(), '{"voices":["calm"]}')
  assert.deepEqual(out.result.headers, { 'content-type': 'application/json', 'x-request-id': 'req-1' })
  assert.equal(b.sent.length, 1)
  const s = b.sent[0]
  assert.equal(s.url, origin + '/v1/voices/calm?page=1')
  assert.equal(s.method, 'GET')
  assert.equal(s.redirect, 'error')
  assert.equal(s.headers.get('authorization'), 'Bearer ' + key)
  assert.equal(s.headers.get('x-trace'), 't-1')
  for (const [name, value] of s.headers) if (name !== 'authorization') assert.equal(value.includes(key), false)
  assert.equal(s.url.includes(key), false)
  // The operation says how it is approved and what the policy allows.
  const caps = (await b.send('GET', '/v1/capabilities', undefined, b.agent)).json()
  const entry = caps.operations.find((x: { id: string }) => x.id === op)
  assert.equal(entry.approval, 'exact_unless_get')
  assert.equal(entry.call_policy.origin, origin)
  // A repeat answers the same call without sending it again or keeping the body.
  const again = (await b.call(
    { method: 'GET', path: '/v1/voices/calm', query: { page: '1' }, headers: { accept: 'application/json', 'x-trace': 't-1' } },
    'get-1',
  )).json()
  assert.equal(again.receipt.replayed, true)
  assert.equal(again.result.body_sha256, out.result.body_sha256)
  assert.equal(b.sent.length, 1)
})

test('a path, method or header outside the policy is refused before anything is sent', async (t) => {
  const b = await broker(t)
  assert.equal((await b.setPolicy(policy)).statusCode, 200)
  let n = 0
  for (const bad of [
    { method: 'GET', path: '/v1/voices/../../admin' },
    { method: 'GET', path: '/v1/voices/%2e%2e/admin' },
    { method: 'GET', path: '/v1/voices/%2E%2E%2Fadmin' },
    { method: 'GET', path: '/v1/voices//x' },
    { method: 'GET', path: '/v1/voices\\x' },
    { method: 'GET', path: 'https://elsewhere.example.com/v1/voices' },
    { method: 'GET', path: '//elsewhere.example.com/v1/voices' },
    { method: 'GET', path: '/v1/voices?admin=1' },
    { method: 'GET', path: '/v1/voices-admin' },
    { method: 'GET', path: '/v2/voices' },
    { method: 'DELETE', path: '/v1/voices/calm' },
    { method: 'GET', path: '/v1/voices', headers: { Authorization: 'Bearer other' } },
    { method: 'GET', path: '/v1/voices', headers: { cookie: 'a=b' } },
    { method: 'GET', path: '/v1/voices', headers: { 'X-HTTP-Method-Override': 'DELETE' } },
    { method: 'GET', path: '/v1/voices', headers: { 'x-trace': 'a\r\nb' } },
    { method: 'GET', path: '/v1/voices', body: 'x' },
    { method: 'POST', path: '/v1/speech', body: 'x', body_base64: 'eA==' },
    { method: 'POST', path: '/v1/speech', body_base64: 'not base64!' },
    { method: 'GET', path: '/v1/voices', url: 'https://elsewhere.example.com' },
  ]) {
    const res = await b.call(bad, 'bad-' + n++)
    assert.equal(res.statusCode, 422, JSON.stringify(bad) + ' ' + res.body)
  }
  // A body larger than the policy allows is refused too.
  assert.equal((await b.setPolicy({ ...policy, max_request_bytes: 16 })).statusCode, 200)
  assert.equal((await b.call({ method: 'POST', path: '/v1/speech', body: 'x'.repeat(17) }, 'big-1')).statusCode, 422)
  assert.equal(b.sent.length, 0)
})

test('a POST waits for the owner, shows no key, and goes out only once approved', async (t) => {
  const b = await broker(t)
  assert.equal((await b.setPolicy(policy)).statusCode, 200)
  b.answer(() => new Response(new Uint8Array([1, 2, 3]), { status: 201, headers: { 'content-type': 'audio/mpeg' } }))
  const args = {
    method: 'POST',
    path: '/v1/speech',
    query: { format: 'mp3' },
    headers: { 'content-type': 'application/json' },
    body: '{"text":"Hello"}',
  }
  const first = (await b.call(args, 'post-1')).json()
  assert.equal(first.status, 'approval_required')
  assert.equal(b.sent.length, 0)
  const pending = (await b.workspace()).approvals.find((x: { id: string }) => x.id === first.execution_id)
  assert.deepEqual(pending.preview, {
    schema: 'secret-call/1',
    method: 'POST',
    origin,
    path: '/v1/speech',
    query: { format: 'mp3' },
    headers: { 'content-type': 'application/json' },
    body_bytes: 16,
    body_sha256: createHash('sha256').update('{"text":"Hello"}').digest('hex'),
    body_shown: true,
    body_text: '{"text":"Hello"}',
    opaque: false,
  })
  // Asking again before the decision sends nothing.
  assert.equal((await b.call(args, 'post-1')).json().status, 'approval_required')
  assert.equal(b.sent.length, 0)
  assert.equal(
    (await b.send('POST', '/admin/approvals/' + first.execution_id, { approve: true }, b.h)).statusCode,
    200,
  )
  const done = (await b.call(args, 'post-1')).json()
  assert.equal(done.status, 'confirmed')
  assert.equal(done.result.status, 201)
  assert.deepEqual(Buffer.from(done.result.body_base64, 'base64'), Buffer.from([1, 2, 3]))
  assert.equal(b.sent.length, 1)
  assert.equal(b.sent[0].method, 'POST')
  assert.equal(b.sent[0].url, origin + '/v1/speech?format=mp3')
  assert.equal(b.sent[0].body.toString(), '{"text":"Hello"}')
  assert.equal(b.sent[0].headers.get('authorization'), 'Bearer ' + key)
})

test('a redirect is not followed and an answer over the cap or echoing the key is refused', async (t) => {
  const b = await broker(t)
  assert.equal((await b.setPolicy({ ...policy, max_response_bytes: 1024 })).statusCode, 200)
  b.answer(() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.com/' } }))
  const moved = (await b.call({ method: 'GET', path: '/v1/voices' }, 'redirect-1')).json()
  assert.equal(moved.status, 'failed_safe')
  assert.equal(moved.normalized_error.code, 'REQUEST_REFUSED')
  assert.equal(JSON.stringify(moved).includes('elsewhere'), false)
  assert.equal(b.sent.length, 1)
  assert.equal(b.sent[0].redirect, 'error')
  b.answer(() => new Response('x'.repeat(2000), { status: 200 }))
  const large = (await b.call({ method: 'GET', path: '/v1/voices' }, 'large-1')).json()
  assert.equal(large.status, 'failed_safe')
  assert.equal(large.result, undefined)
  b.answer(() => new Response('x'.repeat(100), { status: 200, headers: { 'content-length': '5000' } }))
  assert.equal((await b.call({ method: 'GET', path: '/v1/voices' }, 'large-2')).json().status, 'failed_safe')
  b.answer(() => Response.json({ echoed: 'Bearer ' + key }))
  const echoed = (await b.call({ method: 'GET', path: '/v1/voices' }, 'echo-1')).json()
  assert.equal(echoed.status, 'failed_safe')
  assert.equal(JSON.stringify(echoed).includes(key), false)
})

test('a policy change raises the revision and stops a call approved under the earlier one', async (t) => {
  const b = await broker(t)
  const before = await b.revision()
  assert.equal((await b.setPolicy(policy)).statusCode, 200)
  const set = await b.revision()
  assert.equal(set, before + 1)
  const args = { method: 'POST', path: '/v1/speech', body: 'hi' }
  const first = (await b.call(args, 'change-1')).json()
  assert.equal(first.status, 'approval_required')
  await b.send('POST', '/admin/approvals/' + first.execution_id, { approve: true }, b.h)
  assert.equal((await b.setPolicy({ ...policy, origin: 'https://other.example.com' })).statusCode, 200)
  assert.equal(await b.revision(), set + 1)
  assert.equal((await b.call(args, 'change-1')).statusCode, 400)
  assert.equal(b.sent.length, 0)
  const removed = await b.send('DELETE', '/admin/connections/' + b.connection + '/call-policy', undefined, b.h)
  assert.equal(removed.statusCode, 200)
  assert.equal(await b.revision(), set + 2)
  assert.equal((await b.send('DELETE', '/admin/connections/' + b.connection + '/call-policy', undefined, b.h)).statusCode, 404)
  assert.equal((await b.call({ method: 'GET', path: '/v1/voices' }, 'after-removal')).statusCode, 409)
})

test('the key appears in no answer, event, approval or workspace view, and not in the vault files in clear', async (t) => {
  const b = await broker(t)
  assert.equal((await b.setPolicy(policy)).statusCode, 200)
  b.answer(() => Response.json({ ok: true }, { headers: { 'x-request-id': 'req-2' } }))
  await b.call({ method: 'GET', path: '/v1/voices' }, 'leak-1')
  const pending = (await b.call({ method: 'POST', path: '/v1/speech', body: 'hi' }, 'leak-2')).json()
  await b.call({ method: 'GET', path: '/v1/voices/../x' }, 'leak-3')
  const view = await b.workspace()
  assert.ok(view.approvals.some((x: { id: string }) => x.id === pending.execution_id))
  assert.ok(view.events.some((e: { action: string }) => e.action === 'Call policy set'))
  assert.equal(view.connections.find((c: { id: string }) => c.id === b.connection).call_policy.origin, origin)
  await b.send('POST', '/admin/approvals/' + pending.execution_id, { approve: true }, b.h)
  await b.call({ method: 'POST', path: '/v1/speech', body: 'hi' }, 'leak-2')
  await b.workspace()
  await b.send('GET', '/v1/capabilities', undefined, b.agent)
  assert.ok(b.answers.length > 5)
  for (const body of b.answers) assert.equal(body.includes(key), false)
  for (const file of readdirSync(b.dir).filter((f) => f.startsWith('vault.sqlite')))
    assert.equal(readFileSync(join(b.dir, file)).includes(key), false)
})

// Writes the headers (and the body only when given) over a plain socket and reads the status line. A refusal that comes
// back while the body is withheld was decided before the body was read.
function rawStatus(port: number, head: string, body?: Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(head)
      if (body) socket.write(body)
    })
    let got = ''
    socket.setTimeout(10000, () => {
      socket.destroy()
      reject(Error('No answer'))
    })
    socket.on('data', (d) => {
      got += d.toString('latin1')
      const m = /^HTTP\/1\.1 (\d{3})/.exec(got)
      if (m) {
        socket.destroy()
        resolve(Number(m[1]))
      }
    })
    socket.on('error', reject)
  })
}
const rawHead = (path: string, length: number | 'chunked', token?: string) =>
  'POST ' +
  path +
  ' HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nOpenPassword-Protocol-Version: 1\r\n' +
  (token ? 'Authorization: Bearer ' + token + '\r\n' : '') +
  (length === 'chunked' ? 'Transfer-Encoding: chunked\r\n' : 'Content-Length: ' + length + '\r\n') +
  'Connection: close\r\n\r\n'

test('a large body is read only for a grant that may make this call, within its policy', async (t) => {
  const b = await broker(t)
  const address = await b.api.listen({ host: '127.0.0.1', port: 0 })
  const port = Number(new URL(address).port)
  const secretPath = '/v1/operations/' + op + ':invoke'
  const big = 5000000
  // Without a grant, the declared length alone is refused, before any body.
  assert.equal(await rawStatus(port, rawHead(secretPath, big)), 413)
  assert.equal(await rawStatus(port, rawHead(secretPath, big, 'not-a-real-token')), 413)
  // A grant that names the operation, on a stored secret without a policy, is not enough.
  assert.equal(await rawStatus(port, rawHead(secretPath, big, b.token)), 413)
  // Nor is a grant for something else.
  const other = (
    await b.send(
      'POST',
      '/admin/connections',
      { provider: 'github_read', label: 'Code', external_identity: 'octo', secret: 'example-token' },
      b.h,
    )
  ).json().connection_id
  const reader = (
    await b.send('POST', '/admin/grants', { label: 'Reader', connection_id: other, operations: ['github.user.get'], hours: 1 }, b.h)
  ).json().access_token as string
  assert.equal(await rawStatus(port, rawHead(secretPath, big, reader)), 413)
  // An ordinary operation keeps its 64 KiB limit.
  assert.equal(await rawStatus(port, rawHead('/v1/operations/github.user.get:invoke', 70000, reader)), 413)
  assert.equal((await b.setPolicy({ ...policy, opaque_writes: true })).statusCode, 200)
  // Over what the policy allows (1 MiB as base64, with room for the envelope), and a body of unstated length.
  assert.equal(await rawStatus(port, rawHead(secretPath, 2000000, b.token)), 413)
  assert.equal(await rawStatus(port, rawHead(secretPath, 'chunked', b.token)), 411)
  assert.equal(await rawStatus(port, rawHead(secretPath, big, b.token)), 413)
  // Within it, the body is read and the call is made ready for approval.
  const payload = Buffer.from(
    JSON.stringify({
      connection_id: b.connection,
      operation_id: op,
      arguments: { method: 'POST', path: '/v1/speech', body_base64: Buffer.alloc(600000, 7).toString('base64') },
      idempotency_key: 'large-body-1',
    }),
  )
  assert.ok(payload.length > 65536)
  assert.equal(await rawStatus(port, rawHead(secretPath, payload.length, b.token), payload), 200)
  const waiting = (await b.workspace()).approvals.find((x: { op: string }) => x.op === op)
  assert.equal(waiting.preview.body_bytes, 600000)
  assert.equal(b.sent.length, 0)
})

test('a stored key goes only to public addresses, checked when the call is sent', async (t) => {
  const b = await broker(t)
  for (const host of ['127.0.0.1', '10.0.0.5', '172.16.4.4', '192.168.1.1', '100.64.0.1', '169.254.169.254', '0.0.0.0',
    '[::1]', '[fe80::1]', '[fd00::1]'])
    assert.equal((await b.setPolicy({ ...policy, origin: 'https://' + host })).statusCode, 422, host)
  assert.equal((await b.setPolicy({ ...policy, origin: 'https://' + publicAddress })).statusCode, 200)
  assert.equal((await b.setPolicy(policy)).statusCode, 200)
  let n = 0
  for (const to of [
    [{ address: '127.0.0.1', family: 4 }],
    [{ address: '10.1.2.3', family: 4 }],
    [{ address: '::1', family: 6 }],
    [{ address: '::ffff:127.0.0.1', family: 6 }],
    [{ address: '::ffff:a01:203', family: 6 }],
    [
      { address: publicAddress, family: 4 },
      { address: '192.168.0.9', family: 4 },
    ],
    [],
  ]) {
    b.resolve(to)
    const out = (await b.call({ method: 'GET', path: '/v1/voices' }, 'private-' + n++)).json()
    assert.equal(out.status, 'failed_safe', JSON.stringify(to))
    assert.equal(out.normalized_error.code, 'DESTINATION_REFUSED')
  }
  // A write refused for its destination was never sent, so it is not left uncertain.
  const write = (await b.call({ method: 'POST', path: '/v1/speech', body: 'hi' }, 'private-write')).json()
  await b.send('POST', '/admin/approvals/' + write.execution_id, { approve: true }, b.h)
  assert.equal((await b.call({ method: 'POST', path: '/v1/speech', body: 'hi' }, 'private-write')).json().status, 'failed_safe')
  assert.equal(b.sent.length, 0)
  assert.ok(b.looked.every((h) => h === 'api.example.com'))
  // A public answer goes out.
  b.resolve([{ address: publicAddress, family: 4 }])
  assert.equal((await b.call({ method: 'GET', path: '/v1/voices' }, 'public-1')).json().status, 'confirmed')
  assert.equal(b.sent.length, 1)
})

test('a host the operator listed may resolve to a private address', async (t) => {
  const b = await broker(t, 'api.example.com, 10.0.0.5')
  b.resolve([{ address: '10.1.2.3', family: 4 }])
  assert.equal((await b.setPolicy({ ...policy, origin: 'https://10.0.0.5' })).statusCode, 200)
  assert.equal((await b.setPolicy(policy)).statusCode, 200)
  assert.equal((await b.call({ method: 'GET', path: '/v1/voices' }, 'listed-1')).json().status, 'confirmed')
  assert.equal(b.sent.length, 1)
})

test('private, shared, link-local and embedded IPv4 forms are told from public addresses', () => {
  for (const a of ['127.0.0.1', '10.9.9.9', '172.31.0.1', '192.168.0.1', '100.127.0.1', '169.254.0.1', '0.0.0.0', '224.0.0.1',
    '255.255.255.255', '::', '::1', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1',
    '::ffff:10.0.0.1', '::10.0.0.1', '64:ff9b::a00:1', 'not-an-address', '192.0.2.1', '198.51.100.7', '203.0.113.10',
    '2001:db8::1', '2001::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '2002:c000:201::1', '100::1', '2001:2::1',
    // Translated forms carry an IPv4 address too, and a zone names an interface, not another address.
    '::ffff:0:127.0.0.1', '::ffff:0:a00:1', '::ffff:0:10.0.0.1', 'fe80::1%eth0', '[fe80::1%25en0]', '::1%lo0'])
    assert.equal(privateAddress(a), true, a)
  for (const a of [publicAddress, '8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1', '::ffff:8.8.8.8', '::ffff:0:8.8.8.8',
    '2606:4700::1%eth0'])
    assert.equal(privateAddress(a), false, a)
})

test('the approval shows the values and body that make one write differ from another, never the key', async (t) => {
  const b = await broker(t)
  assert.equal((await b.setPolicy(policy)).statusCode, 200)
  const preview = async (args: object, idem: string) => {
    const out = (await b.call(args, idem)).json()
    assert.equal(out.status, 'approval_required', JSON.stringify(out))
    return (await b.workspace()).approvals.find((x: { id: string }) => x.id === out.execution_id).preview
  }
  const one = await preview({ method: 'POST', path: '/v1/speech', query: { voice: 'calm' }, body: 'Hello' }, 'diff-1')
  const two = await preview({ method: 'POST', path: '/v1/speech', query: { voice: 'loud' }, body: 'Hello' }, 'diff-2')
  const three = await preview({ method: 'POST', path: '/v1/speech', query: { voice: 'calm' }, body: 'Jello' }, 'diff-3')
  assert.equal(one.query.voice, 'calm')
  assert.equal(two.query.voice, 'loud')
  assert.equal(one.body_text, 'Hello')
  assert.equal(three.body_text, 'Jello')
  assert.notEqual(one.body_sha256, three.body_sha256)
  // A long value is cut, but two that differ past the cut still read differently.
  // Long values are shown whole while everything fits in the budget.
  const long = 'a'.repeat(900) + '1'
  const whole = await preview({ method: 'POST', path: '/v1/speech', headers: { 'x-note': long }, body: 'x' }, 'long-1')
  assert.equal(whole.headers['x-note'], long)
  // A JSON body is shown exactly as sent: duplicate members and full-precision numbers are not rewritten.
  const exact = '{"amount": 12345678901234567890.123456789, "to": "a", "to": "b"}'
  const json = await preview({ method: 'POST', path: '/v1/speech', body: exact }, 'exact-1')
  assert.equal(json.body_text, exact)
  assert.equal(json.body_sha256, createHash('sha256').update(exact).digest('hex'))
  // Text up to 16 KiB is shown whole.
  const page = 'word '.repeat(3000)
  assert.equal((await preview({ method: 'POST', path: '/v1/speech', body: page }, 'page-1')).body_text, page)
  // Query values beyond what one approval can show (16 KiB in all) are not shown in part.
  const wide = Object.fromEntries(Array.from({ length: 10 }, (_, i) => ['q' + i, String(i).repeat(2000)]))
  // A body or value that cannot be shown is refused, unless the owner allows writes unseen.
  for (const [args, idem] of [
    [{ method: 'POST', path: '/v1/speech', body: 'x'.repeat(16385) }, 'opaque-1'],
    [{ method: 'POST', path: '/v1/speech', body_base64: Buffer.from([0, 255, 1]).toString('base64') }, 'opaque-2'],
    [{ method: 'POST', path: '/v1/speech', body: 'a\u0000b' }, 'opaque-3'],
    [{ method: 'POST', path: '/v1/speech', query: wide, body: 'x' }, 'opaque-6'],
    [{ method: 'POST', path: '/v1/speech', body: 'pay \u202Eevil' }, 'opaque-4'],
  ] as const) {
    const res = await b.call(args, idem)
    assert.equal(res.statusCode, 422, res.body)
    assert.match(res.json().detail, /opaque_writes/)
  }
  assert.equal((await b.setPolicy({ ...policy, opaque_writes: true })).statusCode, 200)
  const binary = Buffer.from([0, 255, 1])
  const unseen = await preview({ method: 'POST', path: '/v1/speech', body_base64: binary.toString('base64') }, 'opaque-5')
  assert.equal(unseen.body_shown, false)
  assert.equal(unseen.body_text, null)
  assert.equal(unseen.body_sha256, createHash('sha256').update(binary).digest('hex'))
  assert.equal(unseen.opaque, true)
  const wideView = await preview({ method: 'POST', path: '/v1/speech', query: wide, body: 'x' }, 'opaque-7')
  assert.equal(wideView.opaque, true)
  assert.equal(wideView.query.q0, wide.q0)
  assert.deepEqual(wideView.query.q9, { bytes: 2000, sha256: createHash('sha256').update(wide.q9).digest('hex') })
  const view = await b.workspace()
  assert.equal(JSON.stringify(view.approvals).includes(key), false)
  const approval = view.approvals.find((x: { preview: { body_shown?: boolean } }) => x.preview.body_shown === false)
  await b.send('POST', '/admin/approvals/' + approval.id, { approve: true }, b.h)
  const done = (await b.call({ method: 'POST', path: '/v1/speech', body_base64: binary.toString('base64') }, 'opaque-5')).json()
  assert.equal(done.status, 'confirmed')
  assert.deepEqual(b.sent.at(-1)!.body, binary)
  // A read is not held for approval, so a long query does not stop it.
  assert.equal((await b.setPolicy({ ...policy, opaque_writes: false })).statusCode, 200)
  assert.equal((await b.call({ method: 'GET', path: '/v1/voices', query: wide }, 'wide-read')).json().status, 'confirmed')
})

test('a large body is refused before it is read for an ineligible issuer, a spent rate or a host-bound grant', async (t) => {
  const large = (b: Awaited<ReturnType<typeof broker>>, port: number) =>
    rawStatus(port, rawHead('/v1/operations/' + op + ':invoke', 2 * 65536, b.token))
  const ready = async (b: Awaited<ReturnType<typeof broker>>) => {
    assert.equal((await b.setPolicy({ ...policy, opaque_writes: true })).statusCode, 200)
    return Number(new URL(await b.api.listen({ host: '127.0.0.1', port: 0 })).port)
  }
  // The credential has passed its deadline, so the grant's issuer may no longer use it.
  const expired = await broker(t)
  const expiredPort = await ready(expired)
  const db = new DatabaseSync(join(expired.dir, 'vault.sqlite'))
  db.prepare("INSERT OR REPLACE INTO credential_deadlines VALUES(?,'credential',1)").run(expired.connection)
  db.close()
  assert.equal(await large(expired, expiredPort), 401)
  // Two requests a minute: two calls spend them, and the large one is refused unread.
  const limited = await broker(t, '', { grantPerMinute: 2 })
  const limitedPort = await ready(limited)
  await limited.call({ method: 'GET', path: '/v1/voices' }, 'rate-1')
  await limited.call({ method: 'GET', path: '/v1/voices' }, 'rate-2')
  assert.equal(await large(limited, limitedPort), 429)
  // A grant bound to a host proves itself over the body, so it keeps the ordinary limit.
  const bound = await broker(t)
  const boundPort = await ready(bound)
  const hostDb = new DatabaseSync(join(bound.dir, 'vault.sqlite'))
  hostDb.prepare('INSERT INTO host_grants VALUES(?,?)').run(bound.grantId, 'host-example')
  hostDb.close()
  assert.equal(await large(bound, boundPort), 413)
  // Only the two reads that spent the rate were sent; none of the large bodies reached the service.
  assert.equal(limited.sent.length, 2)
  assert.equal(expired.sent.length + bound.sent.length, 0)
})

test('a change while the host is being resolved stops the call before it is sent', async (t) => {
  const b = await broker(t)
  assert.equal((await b.setPolicy(policy)).statusCode, 200)
  // The policy changes during the lookup.
  let held = b.pauseLookup()
  let pending = b.call({ method: 'GET', path: '/v1/voices' }, 'race-1')
  await held.arrived
  assert.equal((await b.setPolicy({ ...policy, paths: ['/v1/voices', '/v1/other'] })).statusCode, 200)
  held.release()
  let out = (await pending).json()
  assert.equal(out.status, 'failed_safe')
  assert.equal(out.normalized_error.code, 'CONNECTION_CHANGED')
  // Dispatch is paused during the lookup.
  held = b.pauseLookup()
  pending = b.call({ method: 'GET', path: '/v1/voices' }, 'race-2')
  await held.arrived
  assert.equal((await b.send('POST', '/admin/dispatch', { paused: true }, b.h)).statusCode, 200)
  held.release()
  out = (await pending).json()
  assert.equal(out.status, 'failed_safe')
  assert.equal(out.normalized_error.code, 'DISPATCH_PAUSED')
  assert.equal((await b.send('POST', '/admin/dispatch', { paused: false }, b.h)).statusCode, 200)
  // The grant is revoked during the lookup.
  held = b.pauseLookup()
  pending = b.call({ method: 'GET', path: '/v1/voices' }, 'race-3')
  await held.arrived
  assert.equal((await b.send('DELETE', '/admin/grants/' + b.grantId, undefined, b.h)).statusCode, 200)
  held.release()
  out = (await pending).json()
  assert.equal(out.status, 'failed_safe')
  assert.equal(out.normalized_error.code, 'GRANT_CHANGED')
  assert.equal(b.sent.length, 0)
})

test('a host the operator listed still may not resolve to the broker itself', async (t) => {
  const b = await broker(t, 'api.example.com')
  assert.equal((await b.setPolicy(policy)).statusCode, 200)
  await b.api.listen({ host: '127.0.0.1', port: 0 })
  let n = 0
  for (const to of [
    [{ address: '127.0.0.1', family: 4 }],
    [{ address: '::ffff:127.0.0.1', family: 6 }],
    [
      { address: '10.1.2.3', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ],
  ]) {
    b.resolve(to)
    const out = (await b.call({ method: 'GET', path: '/v1/voices' }, 'self-' + n++)).json()
    assert.equal(out.status, 'failed_safe', JSON.stringify(to))
    assert.equal(out.normalized_error.code, 'DESTINATION_REFUSED')
  }
  assert.equal(b.sent.length, 0)
  // Another private address is still allowed for the listed host.
  b.resolve([{ address: '10.1.2.3', family: 4 }])
  assert.equal((await b.call({ method: 'GET', path: '/v1/voices' }, 'self-ok')).json().status, 'confirmed')
})

test('setting or removing a call policy needs an enrolled passkey', async (t) => {
  const b = await broker(t, '', {}, { passkey: false })
  const url = '/admin/connections/' + b.connection + '/call-policy'
  const set = await b.setPolicy(policy)
  assert.equal(set.statusCode, 403, set.body)
  assert.match(set.body, /passkey/)
  const removed = await b.send('DELETE', url, undefined, b.h)
  assert.equal(removed.statusCode, 403, removed.body)
  assert.match(removed.body, /passkey/)
  // With a passkey, each change is asked for and approved with it.
  b.enroll()
  assert.equal((await b.setPolicy(policy)).statusCode, 200)
  assert.equal((await b.send('DELETE', url, undefined, b.h)).statusCode, 200)
})

test('a path is matched and sent in the one form the service will see, case-sensitively', async (t) => {
  const b = await broker(t)
  // A prefix written with an encoded letter is kept in its decoded form.
  const set = await b.setPolicy({ ...policy, paths: ['/v1/%76oices', '/v1/speech'] })
  assert.equal(set.statusCode, 200, set.body)
  assert.deepEqual(set.json().policy.paths, ['/v1/voices', '/v1/speech'])
  b.answer(() => Response.json({ ok: true }))
  for (const [given, sent] of [
    ['/v1/%76oices/calm', '/v1/voices/calm'],
    ['/v1/voices/%63alm%7e', '/v1/voices/calm~'],
    ['/v1/voices/a%20b%c3%a9', '/v1/voices/a%20b%C3%A9'],
  ]) {
    const before = b.sent.length
    const out = (await b.call({ method: 'GET', path: given }, 'normal-' + given)).json()
    assert.equal(out.status, 'confirmed', given + ' ' + JSON.stringify(out))
    assert.equal(b.sent.length, before + 1)
    assert.equal(new URL(b.sent.at(-1)!.url).pathname, sent)
  }
  let n = 0
  for (const bad of [
    '/v1/voices%2Fadmin',
    '/v1/voices%2fadmin',
    '/v1/voices/%2E%2E/admin',
    '/v1/voices/%5Cadmin',
    '/v1/voices/%25',
    '/v1/voices/%3Badmin',
    '/v1/voices/%0a',
    '/v1/voices/%7F',
    '/V1/voices/calm',
    '/v1/Voices/calm',
    '/v1/%56oices/calm',
    // Path parameters: servlet-style services read '..;' as '..', so a literal ';' never passes.
    '/v1/voices/..;/admin/users',
    '/v1/voices/.;/admin',
    '/v1/voices/calm;jsessionid=1',
    '/v1/voices/..,x/admin',
  ]) {
    const res = await b.call({ method: 'GET', path: bad }, 'abnormal-' + n++)
    assert.equal(res.statusCode, 422, bad + ' ' + res.body)
  }
  assert.equal(b.sent.length, 3)
  // The connector agrees.
  const parsed = callPolicy.parse(policy)
  const built = buildRequest('stored_secret', op, { method: 'GET', path: '/v1/%74oices/x' }, key, undefined, {
    ...parsed,
    paths: ['/v1/toices'],
  })
  assert.equal(built.url.pathname, '/v1/toices/x')
  assert.throws(() => buildRequest('stored_secret', op, { method: 'GET', path: '/v1/voices%2Fadmin' }, key, undefined, parsed))
})

test('a caller sends only the x- headers the policy names', async (t) => {
  const b = await broker(t)
  for (const bad of [
    { ...policy, headers: ['x-http-method-override'] },
    { ...policy, headers: ['x-forwarded-for'] },
    { ...policy, headers: ['X-Trace'] },
    { ...policy, headers: ['authorization'] },
    { ...policy, header: 'x-api-key', headers: ['x-api-key'] },
    { ...policy, headers: Array.from({ length: 21 }, (_, i) => 'x-h' + i) },
  ])
    assert.equal((await b.setPolicy(bad)).statusCode, 422, JSON.stringify(bad))
  // Without a list, no x- header is sent at all.
  const { headers: _named, ...bare } = policy
  assert.equal((await b.setPolicy(bare)).statusCode, 200)
  const refused = await b.call({ method: 'GET', path: '/v1/voices', headers: { 'x-trace': 't' } }, 'hdr-1')
  assert.equal(refused.statusCode, 422)
  assert.equal(
    (await b.call({ method: 'GET', path: '/v1/voices', headers: { accept: 'application/json' } }, 'hdr-2')).json().status,
    'confirmed',
  )
  // With one, those headers go out, and others are still refused.
  assert.equal((await b.setPolicy({ ...policy, headers: ['x-trace'] })).statusCode, 200)
  const named = await b.call({ method: 'GET', path: '/v1/voices', headers: { 'X-Trace': 't-2' } }, 'hdr-3')
  assert.equal(named.json().status, 'confirmed')
  assert.equal(b.sent.at(-1)!.headers.get('x-trace'), 't-2')
  assert.equal((await b.call({ method: 'GET', path: '/v1/voices', headers: { 'x-other': 'o' } }, 'hdr-4')).statusCode, 422)
})

test('an owner with a passkey may give a grant a daily allowance of writes that go out unasked', async (t) => {
  const b = await broker(t, '', {}, { passkey: false })
  const terms = { label: 'Narrator daily', connection_id: b.connection, operations: [op], hours: 1, draft_limit: 2 }
  // Without a passkey the allowance is refused, so a session alone cannot give one.
  const refused = await b.send('POST', '/admin/grants', terms, b.h)
  assert.equal(refused.statusCode, 403, refused.body)
  assert.match(refused.body, /passkey/)
  b.enroll()
  assert.equal((await b.setPolicy(policy)).statusCode, 200)
  const made = await b.send('POST', '/admin/grants', terms, b.h)
  assert.equal(made.statusCode, 200, made.body)
  const agent = { 'openpassword-protocol-version': '1', authorization: 'Bearer ' + made.json().access_token }
  const call = (args: object, idempotency_key: string) =>
    b.send(
      'POST',
      '/v1/operations/' + op + ':invoke',
      { connection_id: b.connection, operation_id: op, arguments: args, idempotency_key },
      agent,
    )
  const write = (text: string) => ({ method: 'POST', path: '/v1/speech', body: JSON.stringify({ text }) })
  // Reads never wait and never count.
  assert.equal((await call({ method: 'GET', path: '/v1/voices' }, 'read-1')).json().status, 'confirmed')
  assert.equal((await call(write('one'), 'w-1')).json().status, 'confirmed')
  assert.equal((await call(write('two'), 'w-2')).json().status, 'confirmed')
  // The third write of the day waits for the owner, as every write does without an allowance.
  const third = (await call(write('three'), 'w-3')).json()
  assert.equal(third.status, 'approval_required')
  assert.equal(b.sent.length, 3)
  assert.equal(b.sent.filter((s) => s.method === 'POST').length, 2)
  // Each use is recorded, and the grant without an allowance still asks every time.
  const view = await b.workspace()
  assert.equal(view.events.filter((e: { action: string }) => e.action === 'Standing approval consumed').length, 2)
  assert.equal((await b.call(write('plain'), 'p-1')).json().status, 'approval_required')
})

test('an allowance is given only for a stored key the grant may call', async (t) => {
  const b = await broker(t)
  const other = (
    await b.send(
      'POST',
      '/admin/connections',
      { provider: 'openai', label: 'Models', external_identity: 'example', secret: 'synthetic-key' },
      b.h,
    )
  ).json().connection_id
  const res = await b.send(
    'POST',
    '/admin/grants',
    { label: 'No allowance here', connection_id: other, operations: ['openai.models'], hours: 1, draft_limit: 2 },
    b.h,
  )
  assert.equal(res.statusCode, 403, res.body)
})

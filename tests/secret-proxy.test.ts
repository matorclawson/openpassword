// The stored-secret loopback proxy against a scripted broker: what it lets through, what it sends as one
// stored_secret.call, how it waits for an approval, and what it logs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { request } from 'node:http'
import {
  serveSecretProxy,
  secretGrant,
  type Invocation,
  type LogLine,
  type SecretPolicy,
} from '../packages/cli/secret-proxy.ts'

const key = 'opx_test-key'
const policy: SecretPolicy = {
  origin: 'https://users-east.rime.ai',
  header: 'Authorization',
  prefix: 'Bearer ',
  methods: ['POST', 'GET'],
  paths: ['/v1/rime-tts'],
  headers: ['x-trace'],
  max_request_bytes: 1024,
  max_response_bytes: 1048576,
  opaque_writes: true,
}
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const confirmed = (
  body: Buffer,
  status = 200,
  headers: Record<string, string> = {},
): Invocation => ({
  status: 'confirmed',
  execution_id: 'ex-1',
  result: {
    status,
    headers: { 'content-type': 'audio/mp3', 'content-length': '999', ...headers },
    body_base64: body.toString('base64'),
    body_bytes: body.length,
    body_sha256: sha(body),
  },
})

type Call = { args: Record<string, unknown>; key: string }
async function proxy(
  t: test.TestContext,
  answers: (call: Call, n: number) => Invocation | Promise<Invocation>,
  options: { waitMs?: number; pollMs?: number } = {},
) {
  const calls: Call[] = [],
    lines: LogLine[] = []
  const { server, ready } = serveSecretProxy({
    port: 0,
    key,
    policy,
    waitMs: options.waitMs ?? 1000,
    pollMs: options.pollMs ?? 10,
    invoke: async (args, idempotencyKey) => {
      const call = { args, key: idempotencyKey }
      calls.push(call)
      return answers(call, calls.length)
    },
    log: (line) => lines.push(line),
  })
  const port = await ready
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const send = (
    method: string,
    path: string,
    body?: Buffer | string,
    headers: Record<string, string> = { authorization: 'Bearer ' + key },
    host = '127.0.0.1:' + port,
  ) =>
    new Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }>(
      (resolve, reject) => {
        const r = request(
          { host: '127.0.0.1', port, method, path, headers: { host, ...headers } },
          (res) => {
            const parts: Buffer[] = []
            res.on('data', (p: Buffer) => parts.push(p))
            res.on('end', () =>
              resolve({
                status: res.statusCode!,
                headers: res.headers,
                body: Buffer.concat(parts),
              }),
            )
          },
        )
        r.on('error', reject)
        r.end(body)
      },
    )
  return { calls, lines, send }
}

test('a text request goes on as one call and the vendor answer comes back as sent', async (t) => {
  const audio = Buffer.from([0xff, 0xfb, 0x90, 0x00, 1, 2, 3])
  const p = await proxy(t, () => confirmed(audio, 200, { 'x-request-id': 'r1' }))
  const got = await p.send('POST', '/v1/rime-tts?lang=en', '{"text":"hi"}', {
    authorization: 'Bearer ' + key,
    'content-type': 'application/json',
    accept: 'audio/mp3',
    'x-trace': 't1',
    'x-other': 'dropped',
    cookie: 'dropped',
  })
  assert.equal(got.status, 200)
  assert.deepEqual(got.body, audio)
  assert.equal(got.headers['content-type'], 'audio/mp3')
  assert.equal(got.headers['x-request-id'], 'r1')
  assert.notEqual(got.headers['content-length'], '999')
  assert.equal(p.calls.length, 1)
  assert.deepEqual(p.calls[0].args, {
    method: 'POST',
    path: '/v1/rime-tts',
    query: { lang: 'en' },
    headers: { 'content-type': 'application/json', accept: 'audio/mp3', 'x-trace': 't1' },
    body: '{"text":"hi"}',
  })
})

test('a binary body goes as base64, and a GET carries none', async (t) => {
  const p = await proxy(t, () => confirmed(Buffer.from('ok')))
  const binary = Buffer.from([0, 1, 2, 255, 254])
  await p.send('POST', '/v1/rime-tts', binary)
  assert.equal(p.calls[0].args.body_base64, binary.toString('base64'))
  assert.equal('body' in p.calls[0].args, false)
  await p.send('GET', '/v1/rime-tts/voices')
  assert.equal('body' in p.calls[1].args || 'body_base64' in p.calls[1].args, false)
})

test('the key is checked before anything reaches the broker', async (t) => {
  const p = await proxy(t, () => confirmed(Buffer.from('ok')))
  assert.equal((await p.send('POST', '/v1/rime-tts', 'x', {})).status, 401)
  assert.equal(
    (await p.send('POST', '/v1/rime-tts', 'x', { authorization: 'Bearer wrong' })).status,
    401,
  )
  assert.equal((await p.send('POST', '/v1/rime-tts', 'x', { authorization: key })).status, 401)
  assert.equal(
    (
      await p.send(
        'POST',
        '/v1/rime-tts',
        'x',
        { authorization: 'Bearer ' + key },
        'evil.example:1',
      )
    ).status,
    403,
  )
  assert.equal(
    (
      await p.send('POST', '/v1/rime-tts', 'x', {
        authorization: 'Bearer ' + key,
        origin: 'https://a.example',
      })
    ).status,
    403,
  )
  assert.equal(p.calls.length, 0)
  assert.equal(p.lines.length, 5)
  assert.ok(p.lines.every((l) => l.outcome === 'refused' && l.execution_id === null))
})

test('methods, paths and sizes outside the policy are refused locally', async (t) => {
  const p = await proxy(t, () => confirmed(Buffer.from('ok')))
  assert.equal((await p.send('DELETE', '/v1/rime-tts')).status, 405)
  assert.equal((await p.send('POST', '/v1/rime-tts-admin', 'x')).status, 404)
  assert.equal((await p.send('POST', '/v2/other', 'x')).status, 404)
  assert.equal((await p.send('POST', '/v1/rime-tts', Buffer.alloc(1025, 97))).status, 413)
  assert.equal((await p.send('POST', '/v1/rime-tts?a=1&a=2', 'x')).status, 400)
  assert.equal(p.calls.length, 0)
})

test('a write waits for the approval and runs once under the same key', async (t) => {
  const p = await proxy(t, (_call, n) =>
    n < 3 ? { status: 'approval_required', execution_id: 'ex-9' } : confirmed(Buffer.from('done')),
  )
  const got = await p.send('POST', '/v1/rime-tts', 'x')
  assert.equal(got.status, 200)
  assert.equal(got.body.toString(), 'done')
  assert.equal(p.calls.length, 3)
  assert.equal(new Set(p.calls.map((c) => c.key)).size, 1)
})

test('a refused approval is a 403, and a wait that runs out is a 504 that is never sent later', async (t) => {
  const refused = await proxy(t, (_c, n) =>
    n < 2
      ? { status: 'approval_required', execution_id: 'ex-r' }
      : { status: 'refused', execution_id: 'ex-r' },
  )
  assert.equal((await refused.send('POST', '/v1/rime-tts', 'x')).status, 403)
  assert.equal(refused.lines[0].execution_id, 'ex-r')
  const slow = await proxy(t, () => ({ status: 'approval_required', execution_id: 'ex-s' }), {
    waitMs: 50,
    pollMs: 20,
  })
  const got = await slow.send('POST', '/v1/rime-tts', 'x')
  assert.equal(got.status, 504)
  const tries = slow.calls.length
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(slow.calls.length, tries)
  assert.equal(slow.lines[0].status, 504)
})

test('two identical requests are two calls with two keys', async (t) => {
  const p = await proxy(t, () => confirmed(Buffer.from('ok')))
  await Promise.all([
    p.send('POST', '/v1/rime-tts', 'same'),
    p.send('POST', '/v1/rime-tts', 'same'),
  ])
  assert.equal(p.calls.length, 2)
  assert.notEqual(p.calls[0].key, p.calls[1].key)
})

test('broker refusals and broken answers never pass for a vendor status', async (t) => {
  const p = await proxy(t, (_c, n) => {
    if (n === 1) throw Object.assign(Error('no'), { status: 403 })
    if (n === 2) throw Object.assign(Error('big'), { status: 413 })
    if (n === 3) throw new TypeError('fetch failed')
    if (n === 4)
      return {
        ...confirmed(Buffer.from('ok')),
        result: { status: 200, body_base64: 'b2s=', body_sha256: '0' },
      }
    return { status: 'ambiguous', execution_id: 'ex-a' }
  })
  assert.equal((await p.send('POST', '/v1/rime-tts', 'x')).status, 403)
  assert.equal((await p.send('POST', '/v1/rime-tts', 'x')).status, 413)
  assert.equal((await p.send('POST', '/v1/rime-tts', 'x')).status, 502)
  assert.equal((await p.send('POST', '/v1/rime-tts', 'x')).status, 502)
  assert.equal((await p.send('POST', '/v1/rime-tts', 'x')).status, 502)
})

test('each request logs one line with sizes and digests, never a body, query value or key', async (t) => {
  const answer = Buffer.from('vendor-answer-text')
  const p = await proxy(t, () => confirmed(answer))
  await p.send('POST', '/v1/rime-tts?secretq=queryvalue', 'request-body-text')
  assert.equal(p.lines.length, 1)
  const line = p.lines[0]
  assert.equal(line.outcome, 'sent')
  assert.equal(line.path, '/v1/rime-tts')
  assert.equal(line.execution_id, 'ex-1')
  assert.equal(line.request_sha256, sha(Buffer.from('request-body-text')))
  assert.equal(line.response_sha256, sha(answer))
  const text = JSON.stringify(line)
  for (const hidden of ['request-body-text', 'vendor-answer-text', 'queryvalue', key])
    assert.equal(text.includes(hidden), false, hidden)
})

test('a grant serves the proxy only for one stored secret with a call policy', () => {
  const caps = (ops: { id: string; call_policy?: SecretPolicy | null }[]) => ({
    connection_id: 'c1',
    label: 'Rime',
    operations: ops,
  })
  assert.deepEqual(
    secretGrant(caps([{ id: 'stored_secret.call', call_policy: policy }]), 'Rime'),
    policy,
  )
  assert.deepEqual(
    secretGrant(caps([{ id: 'stored_secret.call', call_policy: policy }]), 'c1'),
    policy,
  )
  assert.throws(() =>
    secretGrant(caps([{ id: 'stored_secret.call', call_policy: policy }]), 'Other'),
  )
  assert.throws(() =>
    secretGrant(
      caps([{ id: 'stored_secret.call', call_policy: policy }, { id: 'stored_secret.reveal' }]),
      'Rime',
    ),
  )
  assert.throws(() => secretGrant(caps([{ id: 'openai.chat' }]), 'Rime'))
  assert.throws(() => secretGrant(caps([{ id: 'stored_secret.call', call_policy: null }]), 'Rime'))
})

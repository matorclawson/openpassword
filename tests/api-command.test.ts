import test from 'node:test'
import assert from 'node:assert/strict'
import { apiCommand, bodyText, parseApiCall } from '../packages/cli/api.ts'

const id = 'api_0b9d7c1e-0000-4000-8000-000000000001'

function run(args: string[], answers: unknown[], body = '') {
  const sent: any[] = [],
    notes: string[] = []
  let written = ''
  return apiCommand(args, {
    send: async (path, request) => {
      sent.push([path, request])
      return answers.shift()
    },
    out: { write: (text) => (written += String(text)), note: (text) => notes.push(text) },
    body: async () => body || undefined,
    wait: async () => {},
  }).then((status) => ({ status, sent, notes, written }))
}

test('a call is split into its parts, and anything else is refused', () => {
  const { call } = parseApiCall([id, 'get', '/v1/servers?page=2', '--reason', 'look', '--key', 'k'])
  assert.deepEqual(call, { method: 'GET', path: '/v1/servers', query: 'page=2', reason: 'look', idempotency_key: 'k' })
  for (const args of [[id, 'GET'], ['mcp_1', 'GET', '/x'], [id, 'GET', 'x'], [id, 'GET', '/x#y'], [id, 'GET', '/x', '--reason']])
    assert.throws(() => parseApiCall(args), /Usage/, args.join(' '))
})

test('the command waits for the owner under one key and prints only the answer', async () => {
  const done = await run(
    [id, 'POST', '/v1/servers', '--type', 'application/json'],
    [{ state: 'pending' }, { state: 'pending' }, { state: 'answered', status: 201, body: Buffer.from('{"id":7}').toString('base64') }],
    '{"name":"a"}',
  )
  assert.equal(done.status, 0)
  assert.equal(done.written, '{"id":7}')
  assert.equal(done.sent.length, 3)
  assert.deepEqual(done.sent[0], done.sent[2])
  assert.equal(done.sent[0][1].body, '{"name":"a"}')
  assert.match(done.notes[0], /--key /)
})

test('a refusal, a lost call, a withheld answer and an error status all fail', async () => {
  for (const answer of [
    { state: 'denied' },
    { state: 'unknown' },
    { state: 'answered', status: 200 },
    { state: 'answered', status: 200, withheld: 'The answer repeated the key' },
    { state: 'answered', status: 404, body: '' },
  ])
    assert.equal((await run([id, 'GET', '/v1/x'], [answer])).status, 1, JSON.stringify(answer))
})

test('a call left without an answer names its key, and a refusal does not', async () => {
  for (const [error, named] of [
    [Error('connection lost'), true],
    [Object.assign(Error('bad gateway'), { status: 502 }), true],
    [Object.assign(Error('not allowed'), { status: 403 }), false],
  ] as const) {
    const notes: string[] = []
    let key = ''
    await assert.rejects(
      apiCommand([id, 'POST', '/v1/x'], {
        send: async (_path, request: any) => {
          key = request.idempotency_key
          throw error
        },
        out: { write: () => {}, note: (text) => notes.push(text) },
        body: async () => undefined,
      }),
      error,
    )
    assert.equal(notes.some((note) => note.includes('--key ' + key)), named, error.message)
  }
  const unknown = await run([id, 'GET', '/v1/x', '--key', 'k-1'], [{ state: 'unknown' }])
  assert.match(unknown.notes[0], /k-1/)
})

test('a body is sent as the bytes given, or not at all', () => {
  assert.equal(bodyText(Buffer.from('\ufeff{"a":"é"}')), '\ufeff{"a":"é"}')
  assert.equal(bodyText(Buffer.alloc(0)), undefined)
  assert.throws(() => bodyText(Buffer.from([0x61, 0xff])), /not UTF-8/)
})

test('with no arguments it lists what may be called', async () => {
  const listed = await run([], [[{ id, label: 'Cloud', origin: 'https://api.example.com', rules: [{ method: 'POST', path: '/v1/x', mode: 'ask' }] }]])
  assert.match(listed.written, /Cloud  https:\/\/api\.example\.com\n    POST \/v1\/x  \(asks the owner\)/)
})

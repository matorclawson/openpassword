import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OpenPassword } from '../packages/client/index.ts'

const headers = { 'openpassword-protocol-version': '1' }
const refused = (status: number, code: string) =>
  new Response(JSON.stringify({ code, detail: 'Synthetic', public: true }), { status, headers })

test('a call refused before anything was sent is sent again with the same key and a fresh proof', async (t) => {
  const keys: (string | null)[] = [],
    proofs: (string | null)[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const sent = new Headers(init.headers)
    keys.push(sent.get('idempotency-key'))
    proofs.push(sent.get('openpassword-host'))
    return keys.length < 3 ? refused(503, 'broker_updating') : Response.json({ choices: [] }, { headers })
  })
  let signed = 0
  const client = new OpenPassword('http://localhost', 'token', async () => ({
    'OpenPassword-Host': 'proof-' + ++signed,
  }))
  assert.deepEqual(await client.chat('example', 'Hi', 5, 'one'), { choices: [] })
  assert.deepEqual(keys, ['one', 'one', 'one'])
  assert.deepEqual(proofs, ['proof-1', 'proof-2', 'proof-3'])
})

test('a call that may be billed, and any other refusal, is not sent again', async (t) => {
  for (const [status, code] of [
    [502, 'broker_update_interrupted'],
    [503, 'unavailable'],
    [502, 'broker_updating'],
  ] as const) {
    let sends = 0
    const mock = t.mock.method(globalThis, 'fetch', async () => (sends++, refused(status, code)))
    await assert.rejects(new OpenPassword('http://localhost', 'token').chat('example', 'Hi', 5, 'one'), {
      status,
      code,
    })
    assert.equal(sends, 1)
    mock.mock.restore()
  }
})

test('an update that does not end is given up after half a minute', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let sends = 0
  t.mock.method(globalThis, 'fetch', async () => (sends++, refused(503, 'broker_updating')))
  let outcome: { code?: string } | undefined
  const call = new OpenPassword('http://localhost', 'token').connections().catch((error: { code?: string }) => {
    outcome = error
  })
  for (let second = 0; second < 60 && !outcome; second++) {
    // Lets the refusal be read before the clock moves.
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(1000)
  }
  await call
  assert.equal(outcome?.code, 'broker_updating')
  assert.ok(sends > 1 && sends <= 31, String(sends))
})

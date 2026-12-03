import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { reasoningEfforts } from '../server/models.ts'

// A mock provider and synthetic keys only.
const model = 'gpt-5'
const messages = [{ role: 'user', content: 'Hi' }]
const answer = () =>
  Response.json({ id: 'chat-1', choices: [{ message: { role: 'assistant', content: 'Hello' } }], usage: { prompt_tokens: 3, completion_tokens: 4 } })

async function broker(
  t: { after: (fn: () => Promise<void>) => void },
  options: { provider?: string; tariff?: object; maxTokens?: number } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'op-chat-'))
  const sent: { url: string; body: Record<string, unknown> }[] = []
  const api = service(dir, undefined, async (u, init) => {
    sent.push({ url: String(u), body: JSON.parse(String(init?.body)) })
    return answer()
  })
  t.after(async () => {
    db.close()
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    api.inject({ method: 'POST', url, payload, headers })
  const login = await post('/admin/login', {
    token: readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith('.token'))!), 'utf8'),
  })
  const h = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const provider = options.provider ?? 'openai'
  const c = (
    await post('/admin/connections', { provider, label: 'Models', external_identity: 'example', secret: 'test-token' }, h)
  ).json()
  const g = (
    await post(
      '/admin/grants',
      {
        label: 'App',
        connection_id: c.connection_id,
        operations: [provider + '.chat'],
        hours: 1,
        model_lease: { model, max_tokens: options.maxTokens ?? 100, calls: 200, ...(options.tariff ? { tariff: options.tariff } : {}) },
      },
      h,
    )
  ).json()
  assert.ok(g.access_token, JSON.stringify(g))
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  let n = 0
  const chat = (payload: object) =>
    post('/v1/chat/completions', payload, { authorization: 'Bearer ' + g.access_token, 'idempotency-key': 'call-' + n++ })
  const reserved = () => Number(db.prepare('SELECT reserved FROM model_charges ORDER BY rowid DESC LIMIT 1').get()!.reserved)
  return { chat, sent, db, reserved }
}

// A tariff that prices input at a micro-dollar a token and output at two, with an allowance for reasoning.
const tariff = (extra: object = {}) => ({
  source: 'https://example.com/pricing',
  as_of: '2026-12-01',
  budget_micro_usd: 100000,
  input: 1000000,
  output: 2000000,
  ...extra,
})

test('each field is accepted and forwarded to the provider with its value unchanged', async (t) => {
  const b = await broker(t)
  const a = await b.chat({ model, messages, max_completion_tokens: 50, reasoning_effort: 'high' })
  assert.equal(a.statusCode, 200, a.body)
  assert.equal(b.sent[0].url, 'https://api.openai.com/v1/chat/completions')
  assert.deepEqual(b.sent[0].body, { model, messages, stream: false, max_completion_tokens: 50, reasoning_effort: 'high' })
  assert.equal('max_tokens' in b.sent[0].body, false)
  // Each alone as well, and every allowed effort.
  assert.equal((await b.chat({ model, messages, max_tokens: 50, reasoning_effort: 'low' })).statusCode, 200)
  assert.deepEqual(b.sent[1].body, { model, messages, stream: false, max_tokens: 50, reasoning_effort: 'low' })
  assert.equal((await b.chat({ model, messages, max_completion_tokens: 7 })).statusCode, 200)
  assert.deepEqual(b.sent[2].body, { model, messages, stream: false, max_completion_tokens: 7 })
  for (const effort of reasoningEfforts) {
    assert.equal((await b.chat({ model, messages, max_tokens: 5, reasoning_effort: effort })).statusCode, 200, effort)
    assert.equal(b.sent.at(-1)!.body.reasoning_effort, effort)
  }
  assert.deepEqual([...reasoningEfforts], ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'])
})

test('values that are not allowed are refused before the provider is asked', async (t) => {
  const b = await broker(t)
  for (const reasoning_effort of ['ultra', 'LOW', 'High', '', ' low', 'low ', 5, null, ['low'], { level: 'low' }])
    assert.equal((await b.chat({ model, messages, max_tokens: 5, reasoning_effort })).statusCode, 422, JSON.stringify(reasoning_effort))
  for (const max_completion_tokens of [0, -1, 1.5, '5', null, [5]])
    assert.equal((await b.chat({ model, messages, max_completion_tokens })).statusCode, 422, JSON.stringify(max_completion_tokens))
  // Other fields are still not accepted.
  assert.equal((await b.chat({ model, messages, max_tokens: 5, verbosity: 'low' })).statusCode, 422)
  assert.deepEqual(b.sent, [])
})

test('one bound is required and two are refused, whether they differ or not', async (t) => {
  const b = await broker(t)
  const both = await b.chat({ model, messages, max_tokens: 10, max_completion_tokens: 10 })
  assert.equal(both.statusCode, 422)
  assert.match(both.json().detail, /not both/)
  assert.equal((await b.chat({ model, messages, max_tokens: 10, max_completion_tokens: 20 })).statusCode, 422)
  const none = await b.chat({ model, messages })
  assert.equal(none.statusCode, 422)
  assert.match(none.json().detail, /required/)
  assert.deepEqual(b.sent, [])
})

test('the bound is held to the lease whichever field carries it, and the model is the lease\'s exactly', async (t) => {
  const b = await broker(t, { maxTokens: 100 })
  assert.equal((await b.chat({ model, messages, max_tokens: 101 })).statusCode, 403)
  assert.equal((await b.chat({ model, messages, max_completion_tokens: 101 })).statusCode, 403)
  assert.equal((await b.chat({ model, messages, max_completion_tokens: 100 })).statusCode, 200)
  assert.equal((await b.chat({ model, messages, max_tokens: 100 })).statusCode, 200)
  // No aliasing: another name, even a close one, is another model.
  for (const other of ['GPT-5', 'gpt-5-mini', 'gpt-5 ', 'openai/gpt-5'])
    assert.equal((await b.chat({ model: other, messages, max_completion_tokens: 5 })).statusCode, 403, other)
  assert.equal(b.sent.length, 2)
  assert.equal(b.sent.every((x) => x.body.model === model), true)
})

test('max_completion_tokens is reserved as it is, at the highest completion rate; max_tokens keeps its allowance', async (t) => {
  // Output at two micro-dollars a token, reasoning at six, and an allowance for reasoning of 1000 tokens.
  const b = await broker(t, { maxTokens: 200, tariff: tariff({ reasoning: 6000000, reasoning_allowance_tokens: 1000 }) })
  // The bound already counts reasoning: 100 tokens at six, the input and the margin of 5, and no allowance on top.
  assert.equal((await b.chat({ model, messages, max_completion_tokens: 100 })).statusCode, 200)
  const inclusive = b.reserved()
  assert.ok(inclusive >= 600 + 5 && inclusive < 600 + 5 + 200, String(inclusive))
  // The older field is reserved as it always was: with the allowance for reasoning added to the bound.
  assert.equal((await b.chat({ model, messages, max_tokens: 100 })).statusCode, 200)
  const legacy = b.reserved()
  assert.ok(legacy >= 6600 + 5, String(legacy))
  // A smaller bound reserves less, by what it leaves out, at the highest rate.
  assert.equal((await b.chat({ model, messages, max_completion_tokens: 10 })).statusCode, 200)
  assert.ok(inclusive - b.reserved() >= 530, String(b.reserved()))
  // Without a rate for reasoning, the output rate is the highest.
  const plain = await broker(t, { maxTokens: 200, tariff: tariff() })
  assert.equal((await plain.chat({ model, messages, max_completion_tokens: 100 })).statusCode, 200)
  assert.ok(plain.reserved() >= 200 + 5 && plain.reserved() < 200 + 5 + 200, String(plain.reserved()))
})

test('what the model may write and reason is held to the budget, whichever field carries it', async (t) => {
  // 150 tokens at the reasoning rate and the input come to a little over 1000 micro-dollars; 100 come to about 725.
  const b = await broker(t, { maxTokens: 200, tariff: tariff({ reasoning: 6000000, reasoning_allowance_tokens: 1000, budget_micro_usd: 1000 }) })
  assert.equal((await b.chat({ model, messages, max_completion_tokens: 150 })).statusCode, 402)
  assert.equal((await b.chat({ model, messages, max_tokens: 100 })).statusCode, 402)
  assert.deepEqual(b.sent, [])
  assert.equal((await b.chat({ model, messages, max_completion_tokens: 100 })).statusCode, 200)
})

test('a provider that does not take the fields is refused them, and still takes the bound it has', async (t) => {
  const b = await broker(t, { provider: 'openrouter' })
  assert.equal((await b.chat({ model, messages, max_tokens: 5, reasoning_effort: 'low' })).statusCode, 422)
  assert.equal((await b.chat({ model, messages, max_completion_tokens: 5 })).statusCode, 422)
  assert.deepEqual(b.sent, [])
  assert.equal((await b.chat({ model, messages, max_tokens: 5 })).statusCode, 200)
  assert.deepEqual((b.sent as { body: unknown }[])[0].body, { model, messages, stream: false, max_tokens: 5 })
})

test('a request without the new fields is as it was', async (t) => {
  for (const metered of [false, true]) {
    const b = await broker(t, metered ? { tariff: tariff() } : {})
    const res = await b.chat({ model, messages, max_tokens: 10 })
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(res.json().id, 'chat-1')
    assert.deepEqual(b.sent[0].body, { model, messages, stream: false, max_tokens: 10 })
    if (metered) assert.equal(b.reserved() > 0, true)
  }
})

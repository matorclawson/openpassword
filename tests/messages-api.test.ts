import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { messagesToChat, chatToMessage, chatToMessageStream } from '../server/messages.ts'

// A mock provider and synthetic keys only.
const model = 'example-model'
const tariff = {
  source: 'https://example.com/pricing',
  as_of: '2026-12-04',
  budget_micro_usd: 1000000,
  input: 1000000,
  output: 2000000,
}
const chunk = (data: object) => 'data: ' + JSON.stringify(data) + '\n\n'

async function broker(t: TestContext, answer: (body: any) => Response) {
  const dir = mkdtempSync(join(tmpdir(), 'op-messages-'))
  const sent: any[] = []
  const api = service(dir, undefined, async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    sent.push(body)
    return answer(body)
  })
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(async () => {
    db.close()
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    api.inject({ method: 'POST', url, payload, headers })
  const login = await post('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') })
  const owner = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const connection = (
    await post('/admin/connections', { provider: 'openai', label: 'Models', external_identity: 'example', secret: 'test-token' }, owner)
  ).json().connection_id
  const made = await post(
    '/admin/grants',
    {
      label: 'App',
      connection_id: connection,
      operations: ['openai.chat'],
      hours: 1,
      model_lease: { model, max_tokens: 100, calls: 100, tariff },
    },
    owner,
  )
  assert.equal(made.statusCode, 200, made.body)
  const authorization = 'Bearer ' + made.json().access_token
  let calls = 0
  const ask = (payload: object, extra: Record<string, string> = {}) =>
    post('/v1/messages', payload, { authorization, 'idempotency-key': 'call-' + calls++, ...extra })
  const settled = () => ({
    runs: db.prepare('SELECT state FROM runs ORDER BY rowid').all().map((r) => String(r.state)),
    charges: db.prepare('SELECT state FROM model_charges ORDER BY rowid').all().map((r) => String(r.state)),
  })
  return { ask, sent, post, settled }
}

const plain = () =>
  Response.json({
    id: 'chatcmpl-1',
    model,
    choices: [{ message: { role: 'assistant', content: 'Hello there' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 4 },
  })

test('a Messages request is answered as a Messages reply, through the chat route', async (t) => {
  const b = await broker(t, plain)
  const res = await b.ask({
    model,
    max_tokens: 10,
    system: [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }],
    metadata: { user_id: 'example' },
    messages: [{ role: 'user', content: 'Hi' }],
  })
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(res.json(), {
    id: 'msg_chatcmpl-1',
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text: 'Hello there' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 3, output_tokens: 4 },
  })
  assert.deepEqual(b.sent[0], {
    model,
    messages: [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Hi' },
    ],
    stream: false,
    max_tokens: 10,
  })
})

test('tool calls go both ways: tool_use becomes tool_calls, tool_result a tool message', async (t) => {
  const b = await broker(t, () =>
    Response.json({
      id: 'c2',
      choices: [
        {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 6 },
    }),
  )
  const res = await b.ask({
    model,
    max_tokens: 10,
    tools: [{ name: 'lookup', description: 'Find', input_schema: { type: 'object', properties: { q: { type: 'string' } } } }],
    tool_choice: { type: 'any', disable_parallel_tool_use: true },
    messages: [
      { role: 'user', content: 'Find x' },
      { role: 'assistant', content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 'call_1', name: 'lookup', input: { q: 'x' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'found' }] }, { type: 'text', text: 'Thanks' }] },
    ],
  })
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(res.json().content, [{ type: 'tool_use', id: 'call_9', name: 'lookup', input: { q: 'x' } }])
  assert.equal(res.json().stop_reason, 'tool_use')
  assert.deepEqual(b.sent[0].messages, [
    { role: 'user', content: 'Find x' },
    {
      role: 'assistant',
      content: 'Looking.',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }],
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'found' },
    { role: 'user', content: 'Thanks' },
  ])
  assert.equal(b.sent[0].tool_choice, 'required')
  assert.equal(b.sent[0].parallel_tool_calls, false)
  assert.deepEqual(b.sent[0].tools[0].function.parameters, { type: 'object', properties: { q: { type: 'string' } } })
})

test('a stream is translated event by event and ends in message_stop only when the model stream was whole', async (t) => {
  const whole =
    chunk({ id: 's1', model, choices: [{ delta: { role: 'assistant', content: 'Hel' } }] }) +
    chunk({ id: 's1', choices: [{ delta: { content: 'lo' } }] }) +
    chunk({ id: 's1', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'lookup', arguments: '{"q"' } }] } }] }) +
    chunk({ id: 's1', choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"x"}' } }] } }] }) +
    chunk({ id: 's1', choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) +
    chunk({ id: 's1', choices: [], usage: { prompt_tokens: 7, completion_tokens: 8 } }) +
    'data: [DONE]\n\n'
  const sse = (text: string) => new Response(text, { headers: { 'content-type': 'text/event-stream' } })
  let body = whole
  const b = await broker(t, () => sse(body))
  const res = await b.ask({ model, max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'Hi' }] })
  assert.equal(res.statusCode, 200, res.body)
  const events = res.body
    .split('\n\n')
    .filter(Boolean)
    .map((frame) => {
      const [name, data] = frame.split('\n')
      return [name.slice(7), JSON.parse(data.slice(6))] as const
    })
  assert.deepEqual(
    events.map(([name]) => name),
    ['message_start', 'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop'],
  )
  assert.deepEqual(events[1][1].content_block, { type: 'text', text: '' })
  // The call's arguments arrive whole, however chat fragmented them.
  assert.deepEqual(events[6][1].delta, { type: 'input_json_delta', partial_json: '{"q":"x"}' })
  assert.deepEqual(events[5][1].content_block, { type: 'tool_use', id: 'call_a', name: 'lookup', input: {} })
  assert.deepEqual(events[8][1], { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { input_tokens: 7, output_tokens: 8 } })
  assert.equal(events[6][1].index, 1)
  // The stream the broker asked for carries usage, as on the chat route.
  assert.deepEqual(b.sent[0].stream_options, { include_usage: true })

  // A stream cut before the model's own end marker never reaches message_stop.
  body = whole.replace('data: [DONE]\n\n', '')
  // The connection is torn down instead, so a client sees an error, never a finished message.
  await assert.rejects(
    b.ask({ model, max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'Hi' }] }),
    /response destroyed before completion/,
  )
})

test('what cannot be carried over exactly is refused by name, and nothing reaches the model', async (t) => {
  const b = await broker(t, plain)
  const base = { model, max_tokens: 10, messages: [{ role: 'user', content: 'Hi' }] }
  const refused: [object, RegExp][] = [
    [{ ...base, top_k: 5 }, /top_k/],
    [{ ...base, top_p: 0.5 }, /top_p/],
    [{ ...base, stop_sequences: ['x'] }, /stop_sequences/],
    [{ ...base, thinking: { type: 'enabled', budget_tokens: 1024 } }, /thinking/],
    [{ ...base, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] }, /image/],
    [{ ...base, messages: [{ role: 'user', content: [{ type: 'document', source: {} }] }] }, /document/],
    [{ ...base, messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'x', is_error: true }] }] }, /is_error/],
    [{ ...base, tools: [{ type: 'bash_20250124', name: 'bash' }] }, /custom tools/],
    [{ ...base, max_tokens: undefined }, /max_tokens/],
    [{ ...base, temperature: 1.5 }, /temperature/],
  ]
  for (const [request, message] of refused) {
    const res = await b.ask(request)
    assert.equal(res.statusCode, 422, JSON.stringify(request))
    assert.match(res.json().detail, message)
  }
  assert.equal(b.sent.length, 0, 'no refused request was sent on')
  // Who is asking is settled before anything is said about the request.
  const anonymous = await b.post('/v1/messages', { ...base, top_k: 5 })
  assert.equal(anonymous.statusCode, 401)
})

test('the lease and the key rules of the chat route apply unchanged', async (t) => {
  const b = await broker(t, plain)
  const out = await b.ask({ model: 'another-model', max_tokens: 10, messages: [{ role: 'user', content: 'Hi' }] })
  assert.equal(out.statusCode, 403)
  const over = await b.ask({ model, max_tokens: 101, messages: [{ role: 'user', content: 'Hi' }] })
  assert.equal(over.statusCode, 403)
  const same = { model, max_tokens: 10, messages: [{ role: 'user', content: 'Hi' }] }
  assert.equal((await b.ask(same, { 'idempotency-key': 'one' })).statusCode, 200)
  assert.equal((await b.ask(same, { 'idempotency-key': 'one' })).statusCode, 409)
})

test('a finished reply that cannot be a Messages reply is an error, not a changed reply', () => {
  assert.throws(() => chatToMessage({ choices: [{ message: { content: 'x' }, finish_reason: 'weird' }] }, model), /finish reason/)
  assert.throws(
    () => chatToMessage({ choices: [{ message: { tool_calls: [{ id: 'a', function: { name: 'n', arguments: 'not json' } }] }, finish_reason: 'tool_calls' }] }, model),
    /JSON object/,
  )
  assert.equal(chatToMessage({ choices: [{ message: { content: 'x' }, finish_reason: 'content_filter' }] }, model).stop_reason, 'refusal')
  assert.throws(() => messagesToChat({ model, max_tokens: 1, messages: [{ role: 'system', content: 'x' }] }), /role/)
})

const sse = (text: string) => new Response(text, { headers: { 'content-type': 'text/event-stream' } })
const frames = async (res: { body: string }) =>
  res.body
    .split('\n\n')
    .filter(Boolean)
    .map((frame) => {
      const [name, data] = frame.split('\n')
      return [name.slice(7), JSON.parse(data.slice(6))] as [string, any]
    })
const turn = { model, max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'Hi' }] }

test('a completed Messages stream settles the call as confirmed, as a chat stream does; a cut one stays ambiguous', async (t) => {
  const whole =
    chunk({ id: 's', model, choices: [{ delta: { content: 'ok' } }] }) +
    chunk({ id: 's', choices: [{ delta: {}, finish_reason: 'stop' }] }) +
    chunk({ id: 's', choices: [], usage: { prompt_tokens: 2, completion_tokens: 3 } }) +
    'data: [DONE]\n\n'
  let body = whole
  const b = await broker(t, () => sse(body))
  const first = await b.ask(turn)
  assert.ok(first.body.includes('message_stop'))
  const done = b.settled()
  assert.deepEqual(done, { runs: ['confirmed'], charges: ['settled'] })
  body = whole.replace('data: [DONE]\n\n', '')
  await assert.rejects(b.ask(turn), /destroyed/)
  const cut = b.settled()
  assert.equal(cut.runs.at(-1), 'ambiguous', JSON.stringify(cut))
})

test('interleaved tool calls come out as whole blocks, one after another, in order', async (t) => {
  const call = (index: number, extra: object) => chunk({ id: 's', choices: [{ delta: { tool_calls: [{ index, ...extra }] } }] })
  const mixed =
    call(0, { id: 'a', function: { name: 'one', arguments: '{"x":' } }) +
    call(1, { id: 'b', function: { name: 'two', arguments: '{"y":' } }) +
    call(0, { function: { arguments: '1}' } }) +
    call(1, { function: { arguments: '2}' } }) +
    chunk({ id: 's', choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) +
    'data: [DONE]\n\n'
  const b = await broker(t, () => sse(mixed))
  const events = await frames(await b.ask(turn))
  assert.deepEqual(
    events.map(([name, data]) => name + (data.index === undefined ? '' : ':' + data.index)),
    ['message_start', 'content_block_start:0', 'content_block_delta:0', 'content_block_stop:0', 'content_block_start:1', 'content_block_delta:1', 'content_block_stop:1', 'message_delta', 'message_stop'],
  )
  assert.equal(events[2][1].delta.partial_json, '{"x":1}')
  assert.equal(events[5][1].delta.partial_json, '{"y":2}')
})

test('multi-byte text split across provider chunks arrives intact', async (t) => {
  const bytes = Buffer.from(chunk({ id: 's', model, choices: [{ delta: { content: 'café' } }] }) + chunk({ id: 's', choices: [{ delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n')
  const at = bytes.indexOf(Buffer.from('é')) + 1
  const split = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, at))
        controller.enqueue(bytes.subarray(at))
        controller.close()
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  )
  const b = await broker(t, () => split)
  const events = await frames(await b.ask(turn))
  assert.equal(events.find(([name]) => name === 'content_block_delta')![1].delta.text, 'café')
})

test('content order the chat shape cannot keep, and unanswered tool calls, are refused before anything is sent', async (t) => {
  const b = await broker(t, plain)
  const call = { type: 'tool_use', id: 'c1', name: 'lookup', input: {} }
  const result = { type: 'tool_result', tool_use_id: 'c1', content: 'ok' }
  const refused: [object[], RegExp][] = [
    [[{ role: 'user', content: 'a' }, { role: 'assistant', content: [call, { type: 'text', text: 'after' }] }, { role: 'user', content: [result] }], /after a tool_use/],
    [[{ role: 'user', content: 'a' }, { role: 'assistant', content: [call] }, { role: 'user', content: [{ type: 'text', text: 'first' }, result] }], /come before any text/],
    [[{ role: 'user', content: 'a' }, { role: 'assistant', content: [call] }, { role: 'user', content: 'no answer' }], /answered/],
    [[{ role: 'user', content: 'a' }, { role: 'assistant', content: [call] }], /nothing answers/],
    [[{ role: 'user', content: [result] }], /exactly one/],
    [[{ role: 'user', content: 'a' }, { role: 'assistant', content: [call] }, { role: 'user', content: [result, { ...result }] }], /exactly one/],
  ]
  for (const [messages, message] of refused) {
    const res = await b.ask({ model, max_tokens: 10, messages })
    assert.equal(res.statusCode, 422, JSON.stringify(messages))
    assert.match(res.json().detail, message)
  }
  assert.equal(b.sent.length, 0)
})

test('a finished reply with a missing or repeated tool call id is an error', () => {
  const reply = (calls: object[]) => ({ choices: [{ message: { content: null, tool_calls: calls }, finish_reason: 'tool_calls' }] })
  const one = { id: 'a', type: 'function', function: { name: 'n', arguments: '{}' } }
  assert.equal((chatToMessage(reply([one]), model).content as object[]).length, 1)
  assert.throws(() => chatToMessage(reply([one, { ...one, function: { name: 'm', arguments: '{}' } }]), model), /share an id/)
  assert.throws(() => chatToMessage(reply([{ ...one, id: '' }]), model), /id or name/)
  assert.throws(() => chatToMessage(reply([{ id: 'a', function: { arguments: '{}' } }]), model), /id or name/)
})

test('a legacy function_call reply is an error, never an empty tool_use', () => {
  assert.throws(() => chatToMessage({ choices: [{ message: { content: null, function_call: { name: 'n', arguments: '{}' } }, finish_reason: 'function_call' }] }, model), /finish reason/)
  assert.throws(() => chatToMessage({ choices: [{ message: { content: 'x' }, finish_reason: 'tool_calls' }] }, model), /disagree/)
})

async function* from(...parts: string[]) {
  for (const part of parts) yield Buffer.from(part)
}
const drain = async (source: AsyncIterable<Buffer>) => {
  const out: string[] = []
  for await (const part of chatToMessageStream(source, model)) out.push(part.toString())
  return out.join('')
}
const whole =
  chunk({ id: 's', model, choices: [{ delta: { content: 'ok' } }] }) +
  chunk({ id: 's', choices: [{ delta: {}, finish_reason: 'stop' }] }) +
  'data: [DONE]\n\n'
const interruption = '\n\ndata: ' + JSON.stringify({ error: { code: 'broker_update_interrupted', message: 'The broker was updated' } }) + '\n\n'

test('an interruption after the end marker means the reply is not whole, however it arrives', async () => {
  assert.ok((await drain(from(whole))).includes('message_stop'))
  await assert.rejects(drain(from(whole, interruption)), /cut/, 'in a later buffer')
  await assert.rejects(drain(from(whole + interruption)), /cut/, 'in the marker’s own buffer')
  await assert.rejects(drain(from(whole, 'data: {"error":{"code":"x"}}')), /cut/, 'a last frame with no blank line after it')
})

test('streamed tool calls come out in the provider’s own index order, each with its id and name', async () => {
  const call = (index: number, extra: object) => chunk({ id: 's', choices: [{ delta: { tool_calls: [{ index, ...extra }] } }] })
  const end = chunk({ id: 's', choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) + 'data: [DONE]\n\n'
  const out = await drain(from(call(1, { id: 'b', function: { name: 'two', arguments: '{}' } }) + call(0, { id: 'a', function: { name: 'one', arguments: '{}' } }) + end))
  assert.ok(out.indexOf('"name":"one"') < out.indexOf('"name":"two"'), out)
  await assert.rejects(drain(from(call(0, { function: { name: 'one', arguments: '{}' } }) + end)), /id or name/)
  await assert.rejects(drain(from(call(0, { id: 'a', function: { arguments: '{}' } }) + end)), /id or name/)
  await assert.rejects(drain(from(call(-1, { id: 'a', function: { name: 'n', arguments: '{}' } }) + end)), /index/)
  // A fragment that names no slot is never taken for slot zero, and a slot is not given a second identity.
  const noIndex = chunk({ id: 's', choices: [{ delta: { tool_calls: [{ id: 'a', function: { name: 'one', arguments: '{}' } }] } }] })
  await assert.rejects(drain(from(noIndex + end)), /index/)
  await assert.rejects(drain(from(call(0, { id: 'a', function: { name: 'one', arguments: '{' } }) + call(0, { id: 'b', function: { arguments: '}' } }) + end)), /changed its id or name/)
  await assert.rejects(drain(from(call(0, { id: 'a', function: { name: 'one', arguments: '{}' } }) + call(1, { id: 'a', function: { name: 'two', arguments: '{}' } }) + end)), /share an id/)
})

test('a tool call id names one call, and the results must match the calls one to one', async (t) => {
  const b = await broker(t, plain)
  const use = (id: string) => ({ type: 'tool_use', id, name: 'lookup', input: {} })
  const result = (id: string) => ({ type: 'tool_result', tool_use_id: id, content: 'ok' })
  const ask = (messages: object[]) => b.ask({ model, max_tokens: 10, messages })
  const duplicate = await ask([{ role: 'user', content: 'a' }, { role: 'assistant', content: [use('a'), use('a')] }, { role: 'user', content: [result('a'), result('b')] }])
  assert.equal(duplicate.statusCode, 422)
  assert.match(duplicate.json().detail, /more than once/)
  const mismatched = await ask([{ role: 'user', content: 'a' }, { role: 'assistant', content: [use('a'), use('b')] }, { role: 'user', content: [result('a'), result('c')] }])
  assert.equal(mismatched.statusCode, 422)
  // An id used again in a later turn is a second call by that name too.
  const again = await ask([
    { role: 'user', content: 'a' },
    { role: 'assistant', content: [use('a')] },
    { role: 'user', content: [result('a')] },
    { role: 'assistant', content: [use('a')] },
    { role: 'user', content: [result('a')] },
  ])
  assert.equal(again.statusCode, 422)
  assert.equal(b.sent.length, 0)
})

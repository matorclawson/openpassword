// The Anthropic Messages API as a front door onto the chat route. A Messages request is translated to the chat request
// the broker already serves, so every lease, budget, approval and audit rule applies to it unchanged, and the reply is
// translated back. Nothing here reaches a provider, a secret or the database.
//
// Text only. A field or block this cannot carry over exactly is refused with 422 and named, never dropped: a dropped
// field changes what the model is asked. Two hints that do not change what the model sees (`cache_control` on a block,
// and `metadata`) are accepted and ignored, because clients send them on every request.
import { StringDecoder } from 'node:string_decoder'
import { z } from 'zod'
import { Refusal } from './refusal.ts'

type Json = Record<string, unknown>
const refuse = (message: string): never => {
  throw new Refusal(422, message, 'messages_unsupported')
}
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// What the HTTP contract shows for the request. The checks that matter, and the names of what is refused, are in
// `messagesToChat`: the schema here only describes the fields that are accepted.
export const messagesRequest = z.object({
  model: z.string(),
  max_tokens: z.number().int().positive(),
  messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.union([z.string(), z.array(z.object({ type: z.enum(['text', 'tool_use', 'tool_result']) }).passthrough())]) })),
  system: z.union([z.string(), z.array(z.object({ type: z.literal('text'), text: z.string() }).passthrough())]).optional(),
  stream: z.boolean().optional(),
  temperature: z.number().min(0).max(1).optional(),
  tools: z.array(z.object({ name: z.string(), description: z.string().optional(), input_schema: z.record(z.string(), z.unknown()) }).passthrough()).optional(),
  tool_choice: z.object({ type: z.enum(['auto', 'any', 'tool', 'none']), name: z.string().optional(), disable_parallel_tool_use: z.boolean().optional() }).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

const topLevel = new Set([
  'model',
  'max_tokens',
  'messages',
  'system',
  'stream',
  'temperature',
  'tools',
  'tool_choice',
  'metadata',
])
const hints = new Set(['cache_control'])

// A string, or text blocks, as one string. Blocks are joined by a blank line.
function textOf(value: unknown, where: string): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return refuse(where + ' must be a string or a list of text blocks')
  return value
    .map((block) => {
      if (!isObject(block) || block.type !== 'text' || typeof block.text !== 'string')
        return refuse(where + ' may hold text blocks only')
      for (const key of Object.keys(block))
        if (!['type', 'text', ...hints].includes(key)) refuse('The field ' + key + ' on a text block is not supported')
      return block.text
    })
    .join('\n\n')
}

// A Messages request as the chat request it stands for.
export function messagesToChat(body: unknown): Json {
  if (!isObject(body)) return refuse('Send the request as a JSON object')
  for (const key of Object.keys(body)) if (!topLevel.has(key)) refuse('The field ' + key + ' is not supported')
  if (typeof body.model !== 'string') refuse('model is required')
  if (!Number.isInteger(body.max_tokens) || (body.max_tokens as number) < 1) refuse('max_tokens is required')
  if (!Array.isArray(body.messages) || body.messages.length === 0) refuse('messages is required')
  if (body.stream !== undefined && typeof body.stream !== 'boolean') refuse('stream must be true or false')
  if (body.temperature !== undefined && (typeof body.temperature !== 'number' || body.temperature < 0 || body.temperature > 1))
    refuse('temperature must be between 0 and 1')
  const messages: Json[] = []
  if (body.system !== undefined) messages.push({ role: 'system', content: textOf(body.system, 'system') })
  // The ids of the tool calls the last assistant message made, which the very next message must answer, all of them.
  let pending: string[] = []
  // Every tool call id used so far: an id names one call, so a repeat could not be matched to its result.
  const calledBefore = new Set<string>()
  for (const message of body.messages as unknown[]) {
    if (!isObject(message) || (message.role !== 'user' && message.role !== 'assistant'))
      refuse('Each message needs the role user or assistant')
    const m = message as Json
    for (const key of Object.keys(m)) if (key !== 'role' && key !== 'content') refuse('The field ' + key + ' on a message is not supported')
    if (typeof m.content === 'string') {
      if (pending.length) refuse('The tool_use blocks of the message before must be answered by tool_result blocks first')
      messages.push({ role: m.role, content: m.content })
      continue
    }
    if (!Array.isArray(m.content) || m.content.length === 0) refuse('A message needs content')
    const texts: string[] = []
    const calls: Json[] = []
    const results: Json[] = []
    for (const block of m.content as unknown[]) {
      if (!isObject(block) || typeof block.type !== 'string') return refuse('A content block needs a type')
      const allowed =
        block.type === 'text'
          ? ['type', 'text']
          : block.type === 'tool_use'
            ? ['type', 'id', 'name', 'input']
            : block.type === 'tool_result'
              ? ['type', 'tool_use_id', 'content', 'is_error']
              : undefined
      if (!allowed) return refuse('Content blocks of type ' + block.type + ' are not supported (text, tool_use and tool_result only)')
      for (const key of Object.keys(block)) if (!allowed.includes(key) && !hints.has(key)) refuse('The field ' + key + ' on a ' + block.type + ' block is not supported')
      if (block.type === 'text') {
        if (typeof block.text !== 'string') refuse('A text block needs text')
        // Chat keeps an assistant's text apart from its calls, so text after a call would lose its place.
        if (calls.length) refuse('Text after a tool_use block in the same message is not supported')
        texts.push(block.text as string)
      } else if (block.type === 'tool_use') {
        if (m.role !== 'assistant') refuse('tool_use blocks belong to assistant messages')
        if (typeof block.id !== 'string' || typeof block.name !== 'string' || !isObject(block.input))
          refuse('A tool_use block needs id, name and an input object')
        if (calledBefore.has(block.id as string)) refuse('The tool_use id ' + block.id + ' is used more than once')
        calledBefore.add(block.id as string)
        calls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input) } })
      } else {
        if (m.role !== 'user') refuse('tool_result blocks belong to user messages')
        if (typeof block.tool_use_id !== 'string') refuse('A tool_result block needs tool_use_id')
        // Messages requires results to come first in the user message; chat would put them first whatever the order.
        if (texts.length) refuse('tool_result blocks must come before any text in the same message')
        if (block.is_error === true) refuse('A tool_result with is_error true is not supported: the chat route has no way to carry it')
        results.push({ role: 'tool', tool_call_id: block.tool_use_id, content: textOf(block.content ?? '', 'tool_result content') })
      }
    }
    const answered = results.map((x) => String(x.tool_call_id))
    if (pending.length || answered.length) {
      if (
        pending.length !== answered.length ||
        new Set(answered).size !== answered.length ||
        !pending.every((x) => answered.includes(x)) ||
        !answered.every((x) => pending.includes(x))
      )
        refuse('Each tool_use block must be answered by exactly one tool_result block in the next message')
    }
    pending = m.role === 'assistant' ? calls.map((x) => String(x.id)) : []
    if (m.role === 'assistant') {
      messages.push({
        role: 'assistant',
        content: texts.length ? texts.join('\n\n') : null,
        ...(calls.length ? { tool_calls: calls } : {}),
      })
    } else {
      // The tool results answer the assistant's calls, so they come first, as Messages itself requires.
      messages.push(...results)
      if (texts.length) messages.push({ role: 'user', content: texts.join('\n\n') })
    }
  }
  if (pending.length) refuse('The last message makes tool calls that nothing answers')
  const chat: Json = { model: body.model, messages, max_tokens: body.max_tokens, stream: body.stream === true }
  if (body.temperature !== undefined) chat.temperature = body.temperature
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools) || body.tools.length === 0) refuse('tools must be a non-empty list')
    chat.tools = (body.tools as unknown[]).map((tool) => {
      if (!isObject(tool) || (tool.type !== undefined && tool.type !== 'custom'))
        return refuse('Only custom tools with an input_schema are supported')
      for (const key of Object.keys(tool)) if (!['type', 'name', 'description', 'input_schema', ...hints].includes(key)) refuse('The field ' + key + ' on a tool is not supported')
      if (typeof tool.name !== 'string' || !isObject(tool.input_schema)) return refuse('A tool needs a name and an input_schema')
      return {
        type: 'function',
        function: {
          name: tool.name,
          ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
          parameters: tool.input_schema,
        },
      }
    })
  }
  if (body.tool_choice !== undefined) {
    const c = body.tool_choice
    if (!isObject(c)) return refuse('tool_choice must be an object')
    for (const key of Object.keys(c)) if (!['type', 'name', 'disable_parallel_tool_use'].includes(key)) refuse('The field ' + key + ' on tool_choice is not supported')
    if (c.type === 'auto') chat.tool_choice = 'auto'
    else if (c.type === 'any') chat.tool_choice = 'required'
    else if (c.type === 'none') chat.tool_choice = 'none'
    else if (c.type === 'tool' && typeof c.name === 'string') chat.tool_choice = { type: 'function', function: { name: c.name } }
    else refuse('tool_choice type must be auto, any, tool or none')
    if (c.disable_parallel_tool_use === true) chat.parallel_tool_calls = false
    if (c.type === 'none' && chat.tools === undefined) delete chat.tool_choice
  }
  if (chat.tool_choice !== undefined && chat.tool_choice !== 'none' && chat.tools === undefined)
    refuse('tool_choice needs tools')
  return chat
}

const stops: Record<string, string> = {
  stop: 'end_turn',
  length: 'max_tokens',
  tool_calls: 'tool_use',
  content_filter: 'refusal',
}
function stopReason(reason: unknown): string {
  if (typeof reason === 'string' && Object.hasOwn(stops, reason)) return stops[reason]
  throw new Error('Unknown finish reason')
}
function parseInput(text: unknown): Json {
  try {
    const value = JSON.parse(typeof text === 'string' && text !== '' ? text : '{}')
    if (isObject(value)) return value
  } catch {
    // Falls through to the refusal below.
  }
  throw new Error('Tool call arguments are not a JSON object')
}
const tokens = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
const messageId = (id: unknown) => 'msg_' + String(typeof id === 'string' ? id : 'unknown').replace(/[^A-Za-z0-9_-]/g, '')

// A finished chat reply as a Messages reply.
export function chatToMessage(result: unknown, model: string): Json {
  const r = result as { id?: unknown; model?: unknown; choices?: Json[]; usage?: Json }
  const choice = r.choices?.[0]
  if (!choice || !isObject(choice.message)) throw new Error('No choice in the model reply')
  const message = choice.message as Json
  const content: Json[] = []
  if (typeof message.content === 'string' && message.content !== '') content.push({ type: 'text', text: message.content })
  const seen = new Set<string>()
  for (const call of (message.tool_calls as Json[] | undefined) ?? []) {
    const fn = (call.function ?? {}) as Json
    if (typeof call.id !== 'string' || call.id === '' || typeof fn.name !== 'string' || fn.name === '')
      throw new Error('A tool call lacks its id or name')
    if (seen.has(call.id)) throw new Error('Two tool calls share an id')
    seen.add(call.id)
    content.push({ type: 'tool_use', id: call.id, name: fn.name, input: parseInput(fn.arguments) })
  }
  const stop = stopReason(choice.finish_reason)
  if ((stop === 'tool_use') !== content.some((block) => block.type === 'tool_use'))
    throw new Error('The finish reason and the tool calls disagree')
  return {
    id: messageId(r.id),
    type: 'message',
    role: 'assistant',
    model: typeof r.model === 'string' ? r.model : model,
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: tokens(r.usage?.prompt_tokens), output_tokens: tokens(r.usage?.completion_tokens) },
  }
}

const event = (name: string, data: Json) => Buffer.from('event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n')

// A chat event stream as a Messages event stream. Text goes through as it arrives. A tool call's arguments are held until
// the model has finished, then sent whole, because chat may interleave several calls' fragments while Messages needs
// each block complete before the next begins. The source is always read to its end, so the chat route settles the call
// as confirmed or ambiguous by its own rules; a stream that ends without chat's end marker throws, so it never ends in a
// message_stop: an incomplete reply cannot pass for a whole one.
export async function* chatToMessageStream(source: AsyncIterable<Buffer>, model: string): AsyncGenerator<Buffer> {
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  let started = false
  let index = -1
  let textOpen = false
  const tools = new Map<number, { id: unknown; name: unknown; args: string }>()
  let reason: string | undefined
  let usage: Json | undefined
  let finished = false
  let id: unknown
  let named: unknown
  function* start(): Generator<Buffer> {
    if (started) return
    started = true
    yield event('message_start', {
      type: 'message_start',
      message: {
        id: messageId(id),
        type: 'message',
        role: 'assistant',
        model: typeof named === 'string' ? named : model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    })
  }
  function* chunk(data: Json): Generator<Buffer> {
    id ??= data.id
    named ??= data.model
    if (isObject(data.usage)) usage = data.usage
    const choice = (data.choices as Json[] | undefined)?.[0]
    if (!choice) return
    yield* start()
    const delta = (choice.delta ?? {}) as Json
    if (typeof delta.content === 'string' && delta.content !== '') {
      // The tool blocks are sent last, so text after a call could not keep its place: refuse the stream.
      if (tools.size) throw new Error('Text after a tool call cannot keep its order')
      if (!textOpen) {
        index++
        textOpen = true
        yield event('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
      }
      yield event('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: delta.content } })
    }
    for (const call of (delta.tool_calls as Json[] | undefined) ?? []) {
      // A fragment that names no slot could belong to any call, so it is never taken to be the first.
      const slot = call.index
      if (typeof slot !== 'number' || !Number.isInteger(slot) || slot < 0) throw new Error('A tool call has no valid index')
      const fn = (call.function ?? {}) as Json
      const held = tools.get(slot) ?? { id: undefined, name: undefined, args: '' }
      // A call's identity is given once and does not change: a later fragment naming another is a different call.
      if ((held.id !== undefined && call.id !== undefined && call.id !== held.id) || (held.name !== undefined && fn.name !== undefined && fn.name !== held.name))
        throw new Error('A tool call changed its id or name')
      held.id ??= call.id
      held.name ??= fn.name
      if (typeof fn.arguments === 'string') held.args += fn.arguments
      tools.set(slot, held)
    }
    if (typeof choice.finish_reason === 'string') reason = choice.finish_reason
  }
  // Every frame is read to the end of the source, the end marker's own buffer and what follows it included: the broker's
  // interruption event can come after the marker, and the call is then ambiguous, so the stream must not end as whole.
  function* handle(frame: string): Generator<Buffer> {
    const line = frame.split(/\r?\n/).find((l) => l.startsWith('data:'))
    if (!line) return
    const text = line.slice(5).trim()
    if (text === '[DONE]') {
      finished = true
      return
    }
    const data = JSON.parse(text) as Json
    // A cut stream's own error event is not a chat chunk: end here, without a message_stop.
    if (isObject(data.error)) throw new Error('The model stream was cut')
    // Nothing but errors is expected once the model's stream has ended.
    if (!finished) yield* chunk(data)
  }
  for await (const part of source) {
    buffer += decoder.write(part)
    for (;;) {
      const end = buffer.search(/\r?\n\r?\n/)
      if (end < 0) break
      const frame = buffer.slice(0, end)
      buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, '')
      yield* handle(frame)
    }
  }
  // A last frame the source did not end with a blank line.
  buffer += decoder.end()
  if (buffer.trim()) yield* handle(buffer)
  if (!finished) throw new Error('Incomplete model stream')
  const stop = stopReason(reason)
  if ((stop === 'tool_use') !== (tools.size > 0)) throw new Error('The finish reason and the tool calls disagree')
  yield* start()
  if (textOpen) yield event('content_block_stop', { type: 'content_block_stop', index })
  // In the provider's own order, and only whole calls: each needs the id and name a Messages block carries.
  const ids = new Set<string>()
  for (const [, call] of [...tools].sort((a, b) => a[0] - b[0])) {
    if (typeof call.id !== 'string' || call.id === '' || typeof call.name !== 'string' || call.name === '')
      throw new Error('A tool call lacks its id or name')
    if (ids.has(call.id)) throw new Error('Two tool calls share an id')
    ids.add(call.id)
    const input = parseInput(call.args)
    index++
    yield event('content_block_start', {
      type: 'content_block_start',
      index,
      content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} },
    })
    if (Object.keys(input).length)
      yield event('content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: call.args },
      })
    yield event('content_block_stop', { type: 'content_block_stop', index })
  }
  yield event('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stop, stop_sequence: null },
    usage: { input_tokens: tokens(usage?.prompt_tokens), output_tokens: tokens(usage?.completion_tokens) },
  })
  yield event('message_stop', { type: 'message_stop' })
}

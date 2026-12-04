import { z } from 'zod'
import { tariff } from './billing.ts'
export const modelLease = z
  .object({
    model: z.string().trim().min(1).max(200),
    tariff: tariff.optional(),
    calls: z.number().int().min(1).max(10000),
    max_tokens: z.number().int().min(1).max(32768),
    // A chat request that states no length limit is given this lease's `max_tokens`. Off unless asked for.
    add_missing_limit: z.boolean().optional(),
  })
  .strict()
const fname = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  callId = z.string().min(1).max(200)
const call = z
  .object({
    id: callId,
    type: z.literal('function'),
    function: z.object({ name: fname, arguments: z.string().max(64000) }).strict(),
  })
  .strict()
// The pieces a message is made of. Another shape a client sends is added here, and nothing reads message content but
// the size the budget reserves from.
const textLimit = 64000,
  textParts = 128
const text = z.string().max(textLimit)
const participant = fname.optional()
// Content given in parts: text parts only, held together to what one string may hold.
const parts = z
  .array(z.object({ type: z.literal('text'), text }).strict())
  .min(1)
  .max(textParts)
  .refine((all) => all.reduce((n, p) => n + p.text.length, 0) <= textLimit, 'Text is too long')
const message = z.discriminatedUnion('role', [
  z
    .object({ role: z.enum(['system', 'user', 'developer']), content: text, name: participant })
    .strict(),
  z
    .object({
      role: z.literal('assistant'),
      content: text.nullable(),
      name: participant,
      tool_calls: z.array(call).min(1).max(32).optional(),
    })
    .strict()
    .refine((m) => m.content !== null || !!m.tool_calls),
  z
    .object({ role: z.literal('tool'), tool_call_id: callId, content: z.union([text, parts]) })
    .strict(),
])
const tool = z
  .object({
    type: z.literal('function'),
    function: z
      .object({
        name: fname,
        description: z.string().max(4000).optional(),
        parameters: z.record(z.string(), z.unknown()).optional(),
        strict: z.boolean().optional(),
      })
      .strict(),
  })
  .strict()
// The shape of the reply, in the forms the OpenAI route takes and no other. The schema itself is the provider's to read;
// like the rest of the request, it counts toward what is reserved.
const responseFormat = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text') }).strict(),
  z.object({ type: z.literal('json_object') }).strict(),
  z
    .object({
      type: z.literal('json_schema'),
      json_schema: z
        .object({
          name: fname,
          description: z.string().max(4000).optional(),
          schema: z.record(z.string(), z.unknown()),
          strict: z.boolean().optional(),
        })
        .strict(),
    })
    .strict(),
])
// Allowed values of `reasoning_effort`, passed to the provider unchanged and only to a provider that takes it.
export const reasoningEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const
// The providers whose chat route takes `reasoning_effort`, `max_completion_tokens` and `response_format`.
export const reasoningProviders = ['openai']
// The providers that take a limit the broker adds as `max_completion_tokens`, as the vendor registry names the field;
// every other provider takes it as `max_tokens`.
export const completionLimitProviders = ['openai', 'moonshot']
export const chat = z
  .object({
    model: z.string().min(1).max(200),
    messages: z.array(message).min(1).max(100),
    stream: z.boolean().default(false),
    // Never both, and one is required unless the grant's lease supplies it: the route checks that and says so.
    max_tokens: z.number().int().positive().optional(),
    max_completion_tokens: z.number().int().positive().optional(),
    reasoning_effort: z.enum(reasoningEfforts).optional(),
    response_format: responseFormat.optional(),
    temperature: z.number().min(0).max(2).optional(),
    tools: z
      .array(tool)
      .min(1)
      .max(32)
      .refine((ts) => new Set(ts.map((t) => t.function.name)).size === ts.length)
      .optional(),
    tool_choice: z
      .union([
        z.enum(['none', 'auto', 'required']),
        z
          .object({ type: z.literal('function'), function: z.object({ name: fname }).strict() })
          .strict(),
      ])
      .optional(),
    parallel_tool_calls: z.boolean().optional(),
  })
  .strict()
  .refine(
    (b) =>
      typeof b.tool_choice !== 'object' ||
      b.tools?.some(
        (t) => typeof b.tool_choice === 'object' && t.function.name === b.tool_choice.function.name,
      ),
  )

// Embedding models the broker offers, each with the length of its vectors. One for now; OPENPASSWORD_EMBEDDING_MODELS
// (`id:length,id:length`) names the models offered instead, so that others can be added without a release.
export function embeddingModels(env: string | undefined = process.env.OPENPASSWORD_EMBEDDING_MODELS) {
  const list = env?.trim() ? env.split(',').map((x) => x.trim().split(':')) : [['text-embedding-3-large', '3072']]
  return new Map(
    list.map(([id, length]) => {
      if (!/^[A-Za-z0-9._-]{1,100}$/.test(id ?? '') || !/^[1-9][0-9]{0,4}$/.test(length ?? ''))
        throw Error('Invalid embedding model list')
      return [id, Number(length)] as const
    }),
  )
}
// Providers whose embeddings endpoint has the OpenAI shape.
export const embeddingProviders = ['openai']
// What one request may carry: texts, characters in each, and characters in all.
export const embeddingLimits = { items: 64, item: 32000, chars: 200000 }
// No `dimensions`, no `encoding_format`: the broker asks for the model's own vector and floats, and nothing else.
export const embeddings = z
  .object({
    model: z.string().min(1).max(200),
    input: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  })
  .strict()

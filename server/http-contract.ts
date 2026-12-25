// Public agent API. Keep request schemas for provider and model calls shared with their handlers.
import { z } from 'zod'
import { invocation, name } from '../packages/schemas/index.ts'
import { chat, embeddings } from './models.ts'
import { messagesRequest } from './messages.ts'
import { bundleRequest } from './bundles.ts'
import { depositRequest, depositState } from './deposits.ts'

const json = (schema: object) => ({ 'application/json': { schema } })
const schema = (value: z.ZodType) => {
  const { $schema, ...result } = z.toJSONSchema(value, { io: 'input' })
  return result
}
const object = { type: 'object' }
const text = z.string()
const itemList = z.array(text)
const binding = z.object({
  connection_id: text,
  external_identity: text,
  connection_revision: text,
  label: text,
})
const action = z.object({
  id: text,
  method: text,
  path: text,
  query: itemList,
  body: itemList,
  required: itemList,
  connector_revision: text,
  approval: text,
})
const capabilities = binding.extend({
  operations: z.array(action),
  resources: itemList,
  model_lease: z.object({ model: text, remaining: z.number(), max_tokens: z.number() }).nullable(),
})
const visibleConnection = binding.extend({
  connection_revision: text.optional(),
  provider: text,
  status: text,
  operations: itemList,
  resources: itemList,
})

const strings = (...keys: string[]) => ({
  type: 'object',
  required: keys,
  properties: Object.fromEntries(keys.map((k) => [k, { type: 'string' }])),
})
const tokenResponse = strings(
  'device_id',
  'access_token',
  'refresh_token',
  'access_expires_at',
  'refresh_expires_at',
)
const protocol = {
  in: 'header',
  name: 'OpenPassword-Protocol-Version',
  required: true,
  schema: { type: 'string', const: '1' },
}
const bound = [{ bearer: [], hostProof: [] }, { bearer: [] }]
const pairing = [{ hostProof: [] }, {}]
function endpoint(
  operationId: string,
  summary: string,
  options: {
    body?: object
    result?: object
    parameters?: object[]
    security?: object[]
    compatible?: boolean
    empty?: boolean
    pending?: boolean
    stream?: boolean
  } = {},
) {
  return {
    operationId,
    summary,
    security: options.security ?? bound,
    parameters: [...(options.compatible ? [] : [protocol]), ...(options.parameters ?? [])],
    ...(options.body ? { requestBody: { required: true, content: json(options.body) } } : {}),
    responses: {
      ...(options.empty
        ? { '204': { description: 'Agent access revoked' } }
        : {
            '200': {
              description: 'Success',
              content: {
                ...json(options.result ?? object),
                ...(options.stream ? { 'text/event-stream': { schema: { type: 'string' } } } : {}),
              },
            },
          }),
      ...(options.pending
        ? { '428': { description: 'Awaiting approval. Poll at interval_seconds.' } }
        : {}),
      default: { description: 'Request refused or failed. See HTTP status and response body.' },
    },
  }
}
export const httpContract = {
  openapi: '3.1.0',
  info: {
    title: 'OpenPassword agent HTTP API',
    version: '1',
    description:
      'Core agent access, credential operation and model routes. Host-bound agent access requires bearer AND host proof. Bearer alone is available only where standalone agent access is authorized. All paths are relative to the broker origin.',
  },
  components: {
    securitySchemes: {
      bearer: {
        type: 'http',
        scheme: 'bearer',
        description: 'An OpenPassword agent access token.',
      },
      hostProof: {
        type: 'apiKey',
        in: 'header',
        name: 'OpenPassword-Host',
        description: 'Fresh per-request proof from the enrolled host signer.',
      },
    },
  },
  paths: {
    '/v1/vault/deposits': {
      post: endpoint('depositPrivateItem', 'Commit one owner-prepared encrypted item using its five-minute receipt', {
        security:[{}], body:schema(z.object({ticket:z.string().regex(/^[A-Za-z0-9_-]{43}$/)}).strict()),
        result:schema(z.object({saved:z.literal(true)}))
      })
    },
    '/v1/bundles': {
      post: endpoint('requestBundle', 'Ask the owner to approve agent access for many exact lines at once', {
        security: [{ hostProof: [] }],
        body: schema(bundleRequest),
        result: schema(
          z.object({
            bundle_id: text,
            url: text,
            sha256: text,
            expires_at: text,
            interval_seconds: z.number().int(),
            lines: z.array(
              z.object({ line: z.number().int(), label: text, pairing_id: text, device_code: text }),
            ),
          }),
        ),
      }),
    },
    '/v1/connections/deposits': {
      post: endpoint('depositKey', 'Hand one service key to the owner, who approves it as a connection', {
        security: [{ hostProof: [] }],
        body: schema(depositRequest),
        result: schema(
          z.object({
            id: text,
            state: depositState,
            provider: text,
            fingerprint: text,
            url: text,
            expires_at: text,
            connection_id: text.nullable(),
          }),
        ),
      }),
    },
    '/v1/connections/deposits/{id}': {
      get: endpoint('depositStatus', 'Read where a key deposit from this host stands', {
        security: [{ hostProof: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        result: schema(
          z.object({
            id: text,
            state: depositState,
            fingerprint: text,
            connection_id: text.nullable(),
          }),
        ),
      }),
    },
    '/v1/device/authorizations': {
      post: endpoint('pair', 'Request approval for an agent', {
        security: pairing,
        body: schema(z.object({ device_name: name })),
        result: schema(
          z.object({
            pairing_id: text,
            device_code: text,
            user_code: text,
            verification_url: text,
            expires_at: text,
            interval_seconds: z.number().int(),
          }),
        ),
      }),
    },
    '/v1/device/token': {
      post: endpoint('exchange', 'Exchange an approved device code', {
        security: pairing,
        pending: true,
        body: schema(z.object({ device_code: name })),
        result: tokenResponse,
      }),
    },
    '/v1/device/token/refresh': {
      post: endpoint('refresh', 'Rotate the token pair', {
        security: pairing,
        body: schema(z.object({ refresh_token: name })),
        result: tokenResponse,
      }),
    },
    '/v1/device/revoke': {
      post: endpoint('revoke', 'Revoke the authenticated agent access', { empty: true }),
    },
    '/v1/ssh/requests': {
      post: endpoint('sshRequest', 'Ask for a short-lived user on a target host, with a public key just made', {
        body: schema(
          z.object({
            target_id: text,
            public_key: text,
            purpose: text,
            lease_seconds: z.number().int().optional(),
            login_seconds: z.number().int().optional(),
            idempotency_key: text,
          }).strict(),
        ),
        result: schema(z.object({ id: text, state: text, principal: text, intent_sha256: text, approve_by: text })),
      }),
    },
    '/v1/ssh/requests/{id}': {
      get: endpoint('sshRequestGet', 'Read a request; the certificate appears once issued and while it is valid', {
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
      }),
      post: endpoint('sshRequestAct', 'Append :issue to take the certificate once, or :end to end the lease', {
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        body: schema(z.object({}).strict()),
      }),
    },
    '/v1/ssh/keeper/poll': {
      post: endpoint('sshKeeperPoll', 'A keeper reads the signed, complete list of leases for its host', {
        security: [{ hostProof: [] }],
        body: schema(z.object({ seen: z.number().int().min(0).max(4503599627370496).optional() }).strict()),
        result: schema(z.object({ sequence: z.number(), snapshot: text, signature: text })),
      }),
    },
    '/v1/ssh/keeper/report': {
      post: endpoint('sshKeeperReport', 'A keeper reports a lease ready, removed, failed or unclean', {
        security: [{ hostProof: [] }],
        body: schema(
          z.object({
            lease_id: text,
            state: z.enum(['ready', 'removed', 'failed', 'unclean', 'enforced']),
            counts: z.record(z.string(), z.number()).optional(),
            end: z.number().int().optional(),
            reason: z.literal('host_restarted').optional(),
            boot: z.string().optional(),
          }).strict(),
        ),
        result: schema(z.object({ ok: z.literal(true) })),
      }),
    },
    '/v1/mcp/tools': {
      get: endpoint('mcpTools', 'List the remote MCP tools this agent access may call', {
        result: schema(
          z.array(
            z.object({
              server_id: text,
              server: text,
              name: text,
              description: z.string(),
              input_schema: z.unknown(),
              ask: z.boolean(),
              remaining_today: z.number().int(),
            }),
          ),
        ),
      }),
    },
    '/v1/mcp/access-requests': {
      post: endpoint('mcpAccessRequest', 'Ask the owner to let this agent access use a remote MCP service; ask again to read the answer', {
        body: schema(z.object({ server_id: text }).strict()),
        result: schema(z.object({ server_id: text, server: text, state: z.enum(['waiting', 'allowed', 'refused']) })),
      }),
    },
    '/v1/mcp/calls': {
      post: endpoint('mcpCall', 'Call a remote MCP tool; send the same key again after the owner approves', {
        body: schema(
          z
            .object({
              server_id: text,
              tool: text,
              arguments: z.record(z.string(), z.unknown()),
              idempotency_key: text,
            })
            .strict(),
        ),
        result: schema(z.object({ call_id: text, state: text, result: z.unknown().optional() })),
      }),
    },
    '/v1/whoami': {
      get: endpoint('whoami', 'Identify the authenticated agent', {
        result: schema(
          z.object({
            device_id: text,
            host_id: text.nullable(),
            label: text,
            workspace: text,
            connection_id: text,
            expires_at: text,
          }),
        ),
      }),
    },
    '/v1/session': {
      get: endpoint('session', 'Read token and agent access expiry', {
        result: strings('device_id', 'access_expires_at', 'grant_expires_at', 'connection_id'),
      }),
    },
    '/v1/connections': {
      get: endpoint('connections', 'List connections visible to this agent access', {
        result: schema(z.array(visibleConnection)),
      }),
    },
    '/v1/approvals': {
      get: endpoint('approvals', 'List the approvals this agent access asked for', {
        parameters: [
          { in: 'query', name: 'key', schema: { type: 'string', minLength: 1, maxLength: 200 } },
        ],
        result: schema(
          z.array(
            z.object({
              approval_id: text,
              state: z.enum(['waiting', 'approved', 'declined', 'running', 'executed']),
              operation_id: text,
              connection_id: text,
              idempotency_key: text,
              decided_at: text.nullable(),
              line: text,
            }),
          ),
        ),
      }),
    },
    '/v1/capabilities': {
      get: endpoint(
        'capabilities',
        'Discover operation IDs, connection revision, external identity and model lease',
        { result: schema(capabilities) },
      ),
    },
    '/v1/operations/{operation_id}:invoke': {
      post: endpoint('invoke', 'Invoke a granted provider operation', {
        body: schema(invocation),
        result: {
          type: 'object',
          properties: {
            status: { type: 'string' },
            execution_id: { type: 'string' },
            result: {},
            receipt: object,
          },
        },
        parameters: [
          { in: 'path', name: 'operation_id', required: true, schema: { type: 'string' } },
          {
            in: 'header',
            name: 'OpenPassword-Capabilities',
            description: 'Send expected-binding when supplying expect.',
            schema: { type: 'string', const: 'expected-binding' },
          },
        ],
      }),
    },
    '/v1/gemini/references': {
      post: {
        ...endpoint(
          'stageGeminiReference',
          'Stage one PNG reference image for gemini.image.edit. It is kept sealed for this agent access ' +
            'for one hour; the same image staged again returns the same reference.',
          {
            parameters: [
              { in: 'query', name: 'connection_id', required: true, schema: { type: 'string' } },
              {
                in: 'query',
                name: 'sha256',
                required: true,
                schema: { type: 'string', pattern: '^[0-9a-f]{64}$' },
              },
            ],
          },
        ),
        requestBody: {
          required: true,
          content: {
            'image/png': { schema: { type: 'string', format: 'binary', maxLength: 524288 } },
          },
        },
        responses: {
          '201': {
            description: 'Staged',
            content: json(
              schema(
                z.object({
                  reference_id: text,
                  sha256: text,
                  bytes: z.number().int(),
                  expires_at: text,
                }),
              ),
            ),
          },
          default: { description: 'Request refused or failed. See HTTP status and response body.' },
        },
      },
    },
    '/v1/models': {
      get: endpoint('models', 'List models available under this agent access', {
        compatible: true,
        result: schema(
          z.object({
            object: z.literal('list'),
            data: z.array(z.object({ id: text, object: text, owned_by: text })),
          }),
        ),
      }),
    },
    '/v1/chat/completions': {
      post: endpoint('chat', 'Generate a completion with the model lease', {
        body: schema(chat),
        compatible: true,
        stream: true,
        parameters: [{ in: 'header', name: 'Idempotency-Key', schema: { type: 'string' } }],
      }),
    },
    '/v1/messages': {
      post: endpoint('messages', 'Generate a completion with the model lease, in the Anthropic Messages shape', {
        body: schema(messagesRequest),
        compatible: true,
        stream: true,
        parameters: [{ in: 'header', name: 'Idempotency-Key', schema: { type: 'string' } }],
      }),
    },
    '/v1/embeddings': {
      post: endpoint('embeddings', 'Embed text with the model lease', {
        body: schema(embeddings),
        compatible: true,
        result: schema(
          z.object({
            object: z.literal('list'),
            data: z.array(
              z.object({
                object: z.literal('embedding'),
                index: z.number(),
                embedding: z.union([z.array(z.number()), z.string()]),
              }),
            ),
            model: text,
            usage: z.object({ prompt_tokens: z.number(), total_tokens: z.number() }),
          }),
        ),
        parameters: [{ in: 'header', name: 'Idempotency-Key', schema: { type: 'string' } }],
      }),
    },
    '/v1/activity': {
      get: endpoint('activity', 'Read or long-poll this agent’s activity', {
        parameters: [
          { in: 'query', name: 'after', schema: { type: 'integer', minimum: 0 } },
          { in: 'query', name: 'wait', schema: { type: 'integer', minimum: 0, maximum: 20000 } },
        ],
        result: {
          type: 'object',
          required: ['cursor', 'events'],
          properties: { cursor: { type: 'integer' }, events: { type: 'array', items: object } },
        },
      }),
    },
  },
}

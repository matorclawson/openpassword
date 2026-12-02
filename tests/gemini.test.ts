import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildRequest, geminiAspectRatios, geminiModels, providers } from '../packages/connectors/index.ts'
import { service } from '../server/service.ts'

// Synthetic key and image only.
const key = 'example-gemini-key-0000000000000000'
const model = 'gemini-3.1-flash-image'
const op = 'gemini.image.generate'
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)
const build = (args: Record<string, unknown>, secret = key) => buildRequest('google_gemini', op, args, secret)

test('the request is fixed: one model, the key in a header only, a body built from the prompt and ratio', () => {
  assert.deepEqual(geminiModels, [model])
  assert.equal(providers.google_gemini.origin, 'https://generativelanguage.googleapis.com')
  const r = build({ model, prompt: 'A lighthouse at dusk', aspect_ratio: '16:9' })
  assert.equal(
    r.url.href,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image:generateContent',
  )
  assert.equal(r.init.method, 'POST')
  const headers = r.init.headers as Record<string, string>
  assert.equal(headers['x-goog-api-key'], key)
  assert.equal(headers.Authorization, undefined)
  assert.equal(r.url.search, '')
  assert.equal(r.url.href.includes(key), false)
  assert.deepEqual(JSON.parse(String(r.init.body)), {
    contents: [{ role: 'user', parts: [{ text: 'A lighthouse at dusk' }] }],
    generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '16:9' } },
  })
  assert.equal(r.init.redirect, 'error')
  // Without a ratio there is no image configuration, and one image is the same as no count.
  const plain = build({ model, prompt: 'x', count: 1 })
  assert.deepEqual(JSON.parse(String(plain.init.body)).generationConfig, { responseModalities: ['IMAGE'] })
})

test('the model, the prompt, the ratio and the count are checked, and nothing else is accepted', () => {
  for (const bad of [
    { model: 'gemini-3.1-pro', prompt: 'x' },
    { model: 'models/gemini-3.1-flash-image', prompt: 'x' },
    { model: model + ':streamGenerateContent', prompt: 'x' },
    { model, prompt: '' },
    { model, prompt: '   ' },
    { model, prompt: 'x'.repeat(4001) },
    { model, prompt: 7 },
    { model, prompt: 'x', aspect_ratio: '7:5' },
    { model, prompt: 'x', aspect_ratio: 16 },
    { model, prompt: 'x', count: 2 },
    { model, prompt: 'x', count: 4 },
    { model, prompt: 'x', count: '1' },
    { model, prompt: 'x', safetySettings: [] },
    { model, prompt: 'x', generationConfig: { candidateCount: 4 } },
    { model, prompt: 'x', key: 'other' },
    { model, prompt: 'x', url: 'https://example.com' },
    { prompt: 'x' },
    { model },
  ])
    assert.throws(() => build(bad), JSON.stringify(bad))
  assert.equal(build({ model, prompt: 'x'.repeat(4000) }).init.method, 'POST')
  for (const ratio of geminiAspectRatios) assert.ok(build({ model, prompt: 'x', aspect_ratio: ratio }))
  // A credential that could not travel in a header is refused, not sent.
  for (const secret of ['', 'two words', 'line\nbreak', 'k'.repeat(301)])
    assert.throws(() => build({ model, prompt: 'x' }, secret))
})

async function broker(t: { after: (fn: () => Promise<void>) => void }, answer: () => Response) {
  const dir = mkdtempSync(join(tmpdir(), 'op-gemini-'))
  const calls: { url: string; headers: Headers; body: string }[] = []
  const api = service(dir, undefined, async (u, init) => {
    calls.push({ url: String(u), headers: new Headers(init?.headers), body: String(init?.body ?? '') })
    return answer()
  })
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    api.inject({ method: 'POST', url, payload, headers })
  const login = await post('/admin/login', { token: readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith('.token'))!), 'utf8') })
  const h = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const c = (
    await post(
      '/admin/connections',
      { provider: 'google_gemini', label: 'Images', external_identity: 'example', secret: key },
      h,
    )
  ).json()
  const g = (
    await post('/admin/grants', { label: 'Artist', connection_id: c.connection_id, operations: [op], hours: 1 }, h)
  ).json()
  const headers = { 'openpassword-protocol-version': '1', authorization: 'Bearer ' + g.access_token }
  const invoke = (args: object, idempotency_key: string) =>
    post(
      '/v1/operations/' + op + ':invoke',
      { connection_id: c.connection_id, operation_id: op, arguments: args, idempotency_key },
      headers,
    )
  const artifact = (id: string) => api.inject({ method: 'GET', url: '/v1/artifacts/' + id, headers })
  return { calls, invoke, artifact, dir }
}

const image = () =>
  Response.json({
    candidates: [
      { content: { parts: [{ text: 'Here it is' }, { inlineData: { mimeType: 'image/png', data: png.toString('base64') } }] } },
    ],
  })

test('an image is made through the broker and handed back as an artifact; the key is never echoed', async (t) => {
  const b = await broker(t, image)
  const res = await b.invoke({ model, prompt: 'A lighthouse at dusk', aspect_ratio: '1:1' }, 'image-1')
  const done = res.json()
  assert.equal(done.status, 'confirmed', res.body)
  assert.equal(done.result, null)
  assert.equal(done.artifact.media_type, 'image/png')
  assert.equal(done.artifact.filename, 'image.png')
  assert.equal(done.artifact.size_bytes, png.length)
  assert.match(done.artifact.content_sha256, /^sha256:[0-9a-f]{64}$/)
  // One call went out, with the key in its header and nowhere else.
  assert.equal(b.calls.length, 1)
  assert.equal(b.calls[0].headers.get('x-goog-api-key'), key)
  assert.equal(b.calls[0].headers.get('authorization'), null)
  assert.equal(b.calls[0].url.includes(key), false)
  assert.equal(b.calls[0].body.includes(key), false)
  assert.equal(JSON.parse(b.calls[0].body).generationConfig.imageConfig.aspectRatio, '1:1')
  assert.equal(res.body.includes(key), false)
  const file = await b.artifact(done.artifact.artifact_id)
  assert.equal(file.statusCode, 200)
  assert.equal(file.headers['content-type'], 'image/png')
  assert.match(String(file.headers['content-disposition']), /filename="image\.png"/)
  assert.deepEqual(file.rawPayload, png)
  // The same call again is answered from the record, not made again.
  assert.equal((await b.invoke({ model, prompt: 'A lighthouse at dusk', aspect_ratio: '1:1' }, 'image-1')).json().status, 'confirmed')
  assert.equal(b.calls.length, 1)
})

test('another model, extra fields and a bad count are refused before the provider is called', async (t) => {
  const b = await broker(t, image)
  for (const [args, status] of [
    [{ model: 'gemini-3.1-pro', prompt: 'x' }, 422],
    [{ model, prompt: 'x', count: 3 }, 422],
    [{ model, prompt: 'x', safetySettings: [] }, 422],
    [{ model, prompt: 'x', aspect_ratio: '7:5' }, 422],
  ] as const)
    assert.equal((await b.invoke(args, 'refused-' + JSON.stringify(args).length)).statusCode, status, JSON.stringify(args))
  assert.deepEqual(b.calls, [])
})

test('an answer without an image, or with a type other than an image, makes no artifact', async (t) => {
  for (const answer of [
    () => Response.json({ candidates: [{ content: { parts: [{ text: 'no image' }] } }] }),
    () => Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'text/html', data: 'PGI+' } }] } }] }),
    () => new Response('refused', { status: 400 }),
  ]) {
    const b = await broker(t, answer)
    const res = await b.invoke({ model, prompt: 'x' }, 'none-1')
    assert.notEqual(res.json().status, 'confirmed')
    assert.equal(res.json().artifact, undefined)
    assert.equal(res.body.includes(key), false)
  }
})

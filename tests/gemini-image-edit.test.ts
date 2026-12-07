import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { connect } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildRequest } from '../packages/connectors/index.ts'
import { service, type Limits } from '../server/service.ts'
import { geminiReferences } from '../server/gemini-references.ts'
import { Refusal } from '../server/refusal.ts'

// Synthetic key and images only.
const key = 'example-gemini-key-0000000000000000'
const model = 'gemini-3.1-flash-image'
const op = 'gemini.image.edit'
const signature = Buffer.from('89504e470d0a1a0a', 'hex')
// A reference only has to begin as a PNG does; its bytes after that are filler, distinct for each one.
const picture = (seed: number, size = 2000) => Buffer.concat([signature, Buffer.alloc(size - 8, seed)])
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const result = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)
const reference = (n: number) => ({ reference_id: 'gref_' + String(n).padStart(32, '0'), sha256: sha(picture(n)) })

test('the edit request is fixed: the prompt then the images in order, the size, and the key in a header only', () => {
  const images = [picture(1), picture(2), picture(3)].map((b) => b.toString('base64'))
  const args = {
    model,
    prompt: 'Put the lighthouse from the first image into the second',
    references: [reference(1), reference(2), reference(3)],
    aspect_ratio: '16:9',
  }
  const r = buildRequest('google_gemini', op, args, key, images)
  assert.equal(
    r.url.href,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image:generateContent',
  )
  assert.equal(r.url.search, '')
  assert.equal(r.url.href.includes(key), false)
  const headers = r.init.headers as Record<string, string>
  assert.equal(headers['x-goog-api-key'], key)
  assert.equal(headers.Authorization, undefined)
  assert.equal(String(r.init.body).includes(key), false)
  assert.deepEqual(JSON.parse(String(r.init.body)), {
    contents: [
      {
        role: 'user',
        parts: [
          { text: args.prompt },
          ...images.map((data) => ({ inlineData: { mimeType: 'image/png', data } })),
        ],
      },
    ],
    generationConfig: { responseModalities: ['IMAGE'], imageConfig: { imageSize: '1K', aspectRatio: '16:9' } },
  })
  const big = buildRequest('google_gemini', op, { ...args, aspect_ratio: undefined, image_size: '2K' }, key, images)
  assert.deepEqual(JSON.parse(String(big.init.body)).generationConfig.imageConfig, { imageSize: '2K' })
  // The images must be the broker's own, one for each reference; an agent cannot supply them.
  assert.throws(() => buildRequest('google_gemini', op, args, key))
  assert.throws(() => buildRequest('google_gemini', op, args, key, images.slice(1)))
})

test('the edit arguments are checked, and nothing else is accepted', () => {
  const ok = { model, prompt: 'x', references: [reference(1)] }
  const nine = Array.from({ length: 9 }, (_, i) => reference(i + 1))
  for (const bad of [
    { ...ok, model: 'gemini-3.1-pro' },
    { ...ok, prompt: '   ' },
    { ...ok, prompt: 'x'.repeat(4001) },
    { ...ok, prompt: 'Caption \u202Eright to left' },
    { ...ok, prompt: 'zero\u200Bwidth' },
    { ...ok, prompt: 'bell\u0007' },
    { ...ok, references: [] },
    { ...ok, references: nine },
    { ...ok, references: [reference(1), reference(1)] },
    { ...ok, references: [reference(1), { ...reference(2), sha256: reference(1).sha256 }] },
    { ...ok, references: [{ ...reference(1), extra: true }] },
    { ...ok, references: [{ reference_id: 'other', sha256: reference(1).sha256 }] },
    { ...ok, references: [{ ...reference(1), sha256: 'A'.repeat(64) }] },
    { ...ok, references: ['gref_' + '0'.repeat(32)] },
    { ...ok, image_size: '4K' },
    { ...ok, image_size: '1k' },
    { ...ok, aspect_ratio: '7:5' },
    { ...ok, count: 1 },
    { ...ok, data: 'iVBORw0KGgo=' },
    { model, prompt: 'x' },
  ])
    assert.throws(
      () =>
        buildRequest(
          'google_gemini',
          op,
          bad,
          key,
          ((bad as { references?: unknown[] }).references ?? []).map(() => 'iVBORw0KGgo='),
        ),
      JSON.stringify(bad).slice(0, 200),
    )
  const eight = Array.from({ length: 8 }, (_, i) => reference(i + 1))
  assert.ok(buildRequest('google_gemini', op, { ...ok, references: eight }, key, eight.map(() => 'iVBORw0KGgo=')))
  // Line breaks and tabs are ordinary text.
  const lines = { ...ok, prompt: 'First line\nSecond line\r\n\tindented' }
  assert.ok(buildRequest('google_gemini', op, lines, key, ['iVBORw0KGgo=']))
  for (const prompt of ['\u202E', 'a\u200Bb'])
    assert.throws(() => buildRequest('google_gemini', 'gemini.image.generate', { model, prompt }, key))
  assert.ok(buildRequest('google_gemini', 'gemini.image.generate', { model, prompt: lines.prompt }, key))
})

const tokenFile = (dir: string) => join(dir, readdirSync(dir).find((f) => f.endsWith('.token'))!)
const answer = () =>
  Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: result.toString('base64') } }] } }] })

async function broker(t: { after: (fn: () => Promise<void>) => void }, limits: Limits = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'op-gemini-edit-'))
  const calls: { url: string; headers: Headers; body: string }[] = []
  const fake: typeof fetch = async (u, init) => {
    calls.push({ url: String(u), headers: new Headers(init?.headers), body: String(init?.body ?? '') })
    return answer()
  }
  let api = service(dir, undefined, fake, undefined, undefined, limits)
  let closed = false
  t.after(async () => {
    if (!closed) await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    api.inject({ method: 'POST', url, payload, headers })
  const login = await post('/admin/login', { token: readFileSync(tokenFile(dir), 'utf8') })
  const h = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const connect = async (label = 'Images') =>
    String(
      (
        await post(
          '/admin/connections',
          { provider: 'google_gemini', label, external_identity: 'example', secret: key },
          h,
        )
      ).json().connection_id,
    )
  const connection = await connect()
  const agent = async (operations: string[], on = connection) => {
    const g = (await post('/admin/grants', { label: 'Artist', connection_id: on, operations, hours: 1 }, h)).json()
    return { 'openpassword-protocol-version': '1', authorization: 'Bearer ' + g.access_token }
  }
  const headers = await agent([op])
  const stage = (
    bytes: Buffer,
    digest = sha(bytes),
    as: Record<string, string> = headers,
    on = connection,
    type = 'image/png',
  ) =>
    api.inject({
      method: 'POST',
      url: '/v1/gemini/references?connection_id=' + on + '&sha256=' + digest,
      payload: bytes,
      headers: { ...as, 'content-type': type },
    })
  const invoke = (
    operation: string,
    args: object,
    idempotency_key: string,
    as: Record<string, string> = headers,
  ) =>
    post(
      '/v1/operations/' + operation + ':invoke',
      { connection_id: connection, operation_id: operation, arguments: args, idempotency_key },
      as,
    )
  const call = (args: object, idempotency_key: string, as: Record<string, string> = headers) =>
    invoke(op, args, idempotency_key, as)
  const listen = (): Promise<string> => api.listen({ host: '127.0.0.1', port: 0 })
  const approve = (execution: string) => post('/admin/approvals/' + execution, { approve: true }, h)
  const workspace = async () => (await api.inject({ method: 'GET', url: '/admin/workspace', headers: h })).json()
  const artifact = (id: string) => api.inject({ method: 'GET', url: '/v1/artifacts/' + id, headers })
  const db = () => new DatabaseSync(join(dir, 'vault.sqlite'))
  // The broker is stopped and started again on the same store, as a restart would.
  const restart = async () => {
    closed = true
    await api.close()
    api = service(dir, undefined, fake, undefined, undefined, limits)
    closed = false
  }
  return {
    calls,
    stage,
    call,
    invoke,
    listen,
    approve,
    workspace,
    artifact,
    db,
    agent,
    connect,
    restart,
    connection,
    headers,
    dir,
  }
}

test('a reference is staged only as a PNG with its own digest, within the size limit, under the edit grant', async (t) => {
  const b = await broker(t)
  const good = picture(1)
  const staged = await b.stage(good)
  assert.equal(staged.statusCode, 201, staged.body)
  const ref = staged.json()
  assert.match(ref.reference_id, /^gref_[0-9a-f]{32}$/)
  assert.equal(ref.sha256, sha(good))
  assert.equal(ref.bytes, good.length)
  const left = Date.parse(ref.expires_at) - Date.now()
  assert.ok(left > 3500000 && left <= 3600000, String(left))
  // Not a PNG.
  const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(100, 1)])
  assert.equal((await b.stage(gif)).statusCode, 422)
  assert.equal((await b.stage(signature)).statusCode, 422)
  // A digest that is not of these bytes.
  assert.equal((await b.stage(picture(2), sha(picture(3)))).statusCode, 422)
  assert.equal((await b.stage(picture(2), 'z'.repeat(64))).statusCode, 422)
  // At most 524,288 bytes.
  assert.equal((await b.stage(picture(4, 524289))).statusCode, 413)
  assert.equal((await b.stage(picture(4, 524288))).statusCode, 201)
  // Another content type.
  assert.equal((await b.stage(picture(5), undefined, b.headers, b.connection, 'application/octet-stream')).statusCode, 415)
  // A grant without the edit operation, a grant on another connection, and no grant.
  const generateOnly = await b.agent(['gemini.image.generate'])
  assert.equal((await b.stage(picture(6), undefined, generateOnly)).statusCode, 403)
  const other = await b.connect('Other images')
  const elsewhere = await b.agent([op], other)
  assert.equal((await b.stage(picture(6), undefined, elsewhere)).statusCode, 403)
  assert.equal((await b.stage(picture(6), undefined, b.headers, other)).statusCode, 403)
  assert.equal((await b.stage(picture(6), undefined, { 'openpassword-protocol-version': '1' })).statusCode, 401)
  // Two references held: the good one and the largest.
  const db = b.db()
  t.after(() => db.close())
  assert.equal(db.prepare('SELECT count(*) AS n FROM gemini_references').get()!.n, 2)
  // The image is kept sealed: its bytes are nowhere in the store as written.
  const row = db.prepare('SELECT content FROM gemini_references WHERE id=?').get(ref.reference_id)!
  assert.equal(String(row.content).includes(good.toString('base64').slice(0, 40)), false)
})

test('the same image staged again by the same grant is the same reference, and a grant holds at most 32', async (t) => {
  const b = await broker(t)
  const first = (await b.stage(picture(1))).json()
  const again = await b.stage(picture(1))
  assert.equal(again.statusCode, 201)
  assert.deepEqual(again.json(), first)
  // Restaging does not extend the hour: the reference keeps the expiry it was given, whatever it is now.
  const db = b.db()
  t.after(() => db.close())
  const sooner = Date.now() + 600000
  db.prepare('UPDATE gemini_references SET expires=? WHERE id=?').run(sooner, first.reference_id)
  const later = await b.stage(picture(1))
  assert.equal(later.statusCode, 201)
  assert.deepEqual(later.json(), { ...first, expires_at: new Date(sooner).toISOString() })
  assert.equal(db.prepare('SELECT expires FROM gemini_references WHERE id=?').get(first.reference_id)!.expires, sooner)
  // Another grant staging the same bytes has its own reference.
  const second = await b.agent([op])
  const theirs = (await b.stage(picture(1), undefined, second)).json()
  assert.notEqual(theirs.reference_id, first.reference_id)
  for (let i = 2; i <= 32; i++) assert.equal((await b.stage(picture(i))).statusCode, 201, String(i))
  assert.equal((await b.stage(picture(33))).statusCode, 409)
  // A repeat of one already held is still answered, and the other grant is unaffected.
  assert.equal((await b.stage(picture(5))).statusCode, 201)
  assert.equal((await b.stage(picture(33), undefined, second)).statusCode, 201)
})

test('an edit names only this grant’s unexpired references with their own digests, and is refused otherwise', async (t) => {
  const b = await broker(t)
  const refs = []
  for (let i = 1; i <= 9; i++) refs.push((await b.stage(picture(i))).json())
  const named = (r: { reference_id: string; sha256: string }) => ({ reference_id: r.reference_id, sha256: r.sha256 })
  const base = { model, prompt: 'Combine these' }
  // Another grant on the same connection stages its own image.
  const other = await b.agent([op])
  const foreign = (await b.stage(picture(50), undefined, other)).json()
  const db = b.db()
  t.after(() => db.close())
  const expired = (await b.stage(picture(60))).json()
  db.prepare('UPDATE gemini_references SET expires=? WHERE id=?').run(Date.now() - 1, expired.reference_id)
  const cases: [string, object, number][] = [
    ['unknown', { ...base, references: [{ reference_id: 'gref_' + 'f'.repeat(32), sha256: refs[0].sha256 }] }, 403],
    ['expired', { ...base, references: [named(expired)] }, 403],
    ['foreign', { ...base, references: [named(foreign)] }, 403],
    ['digest of another image', { ...base, references: [{ reference_id: refs[0].reference_id, sha256: refs[1].sha256 }] }, 422],
    ['nine', { ...base, references: refs.map(named) }, 422],
    ['repeated', { ...base, references: [named(refs[0]), named(refs[0])] }, 422],
    ['size', { ...base, references: [named(refs[0])], image_size: '4K' }, 422],
    ['none', { ...base, references: [] }, 422],
    ['inline data', { ...base, references: [{ ...named(refs[0]), data: 'iVBORw0KGgo=' }] }, 422],
  ]
  for (const [why, args, status] of cases) {
    const res = await b.call(args, 'refused-' + why)
    assert.equal(res.statusCode, status, why + ': ' + res.body)
  }
  // Nothing reached the provider, and nothing waits for the owner.
  assert.equal(b.calls.length, 0)
  assert.equal(db.prepare("SELECT count(*) AS n FROM runs WHERE op='gemini.image.edit'").get()!.n, 0)
  // The other grant can use its own reference.
  assert.equal((await b.call({ ...base, references: [named(foreign)] }, 'theirs', other)).json().status, 'approval_required')
})

test('the owner approves each edit, seeing the prompt and each image by position, digest and size', async (t) => {
  const b = await broker(t)
  // The customer case: seven ordered references, the largest 241,702 bytes.
  const sizes = [241702, 120000, 98000, 87000, 64000, 52000, 45491]
  const images = sizes.map((size, i) => picture(i + 1, size))
  assert.equal(images.reduce((n, x) => n + x.length, 0), 708193)
  const refs = []
  for (const image of images) refs.push((await b.stage(image)).json())
  const args = {
    model,
    prompt: 'Place the product from images 1 to 3 on the backgrounds of images 4 to 7',
    references: refs.map((r) => ({ reference_id: r.reference_id, sha256: r.sha256 })),
  }
  const asked = (await b.call(args, 'edit-1')).json()
  assert.equal(asked.status, 'approval_required')
  assert.equal(b.calls.length, 0)
  const shown = (await b.workspace()).approvals.find((a: { id: string }) => a.id === asked.execution_id)
  assert.deepEqual(shown.preview, {
    schema: 'gemini-image-edit/1',
    model,
    prompt: args.prompt,
    image_size: '1K',
    references: images.map((image, i) => ({ position: i + 1, sha256: sha(image), size_bytes: image.length })),
  })
  // No image bytes are part of what the owner is shown.
  assert.equal(JSON.stringify(shown).includes(images[0].toString('base64').slice(0, 40)), false)
  assert.equal((await b.approve(asked.execution_id)).statusCode, 200)
  const res = await b.call(args, 'edit-1')
  const done = res.json()
  assert.equal(done.status, 'confirmed', res.body)
  assert.equal(done.artifact.media_type, 'image/png')
  assert.equal(done.artifact.size_bytes, result.length)
  assert.equal(done.artifact.content_sha256, 'sha256:' + sha(result))
  // One call went out: the prompt, then the images in the order named, at 1K, with the key in its header only.
  assert.equal(b.calls.length, 1)
  const sent = b.calls[0]
  assert.equal(sent.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image:generateContent')
  assert.equal(sent.url.includes(key), false)
  assert.equal(sent.headers.get('x-goog-api-key'), key)
  assert.equal(sent.headers.get('authorization'), null)
  assert.equal(sent.body.includes(key), false)
  assert.deepEqual(JSON.parse(sent.body), {
    contents: [
      {
        role: 'user',
        parts: [
          { text: args.prompt },
          ...images.map((image) => ({ inlineData: { mimeType: 'image/png', data: image.toString('base64') } })),
        ],
      },
    ],
    generationConfig: { responseModalities: ['IMAGE'], imageConfig: { imageSize: '1K' } },
  })
  assert.equal(res.body.includes(key), false)
  const file = await b.artifact(done.artifact.artifact_id)
  assert.equal(file.statusCode, 200)
  assert.equal(file.headers['content-type'], 'image/png')
  assert.deepEqual(file.rawPayload, result)
  // The same call again is answered from the record, not made again.
  assert.equal((await b.call(args, 'edit-1')).json().status, 'confirmed')
  assert.equal(b.calls.length, 1)
})

test('expired references are wiped from the store, on the next staging and when the broker starts', async (t) => {
  const b = await broker(t)
  const one = (await b.stage(picture(1))).json()
  const two = (await b.stage(picture(2))).json()
  let db = b.db()
  const ids = () => db.prepare('SELECT id FROM gemini_references ORDER BY id').all().map((r) => r.id)
  db.prepare('UPDATE gemini_references SET expires=? WHERE id=?').run(Date.now() - 1, one.reference_id)
  // An expired reference cannot be used, even before it is wiped.
  const args = { model, prompt: 'x', references: [{ reference_id: one.reference_id, sha256: one.sha256 }] }
  assert.equal((await b.call(args, 'late')).statusCode, 403)
  // Staging anything wipes what has expired.
  db.prepare('UPDATE gemini_references SET expires=? WHERE id=?').run(Date.now() - 1, two.reference_id)
  const three = (await b.stage(picture(3))).json()
  assert.deepEqual(ids(), [three.reference_id])
  // A broker starting on the store wipes what expired while it was stopped.
  db.prepare('UPDATE gemini_references SET expires=? WHERE id=?').run(Date.now() - 1, three.reference_id)
  db.close()
  await b.restart()
  db = b.db()
  t.after(() => db.close())
  assert.deepEqual(ids(), [])
  const gone = { model, prompt: 'x', references: [{ reference_id: three.reference_id, sha256: three.sha256 }] }
  assert.equal((await b.call(gone, 'after-restart')).statusCode, 403)
})

test('an approved edit is refused, with no provider call, when a reference expired before it was sent', async (t) => {
  const b = await broker(t)
  const first = (await b.stage(picture(1))).json(),
    second = (await b.stage(picture(2))).json()
  const args = {
    model,
    prompt: 'Put the first image on the second',
    references: [first, second].map((r) => ({ reference_id: r.reference_id, sha256: r.sha256 })),
  }
  const asked = (await b.call(args, 'edit-late')).json()
  assert.equal(asked.status, 'approval_required')
  assert.equal((await b.approve(asked.execution_id)).statusCode, 200)
  // The owner approved; the second image expires before the agent sends the approved call.
  const db = b.db()
  t.after(() => db.close())
  db.prepare('UPDATE gemini_references SET expires=? WHERE id=?').run(Date.now() - 1, second.reference_id)
  const late = await b.call(args, 'edit-late')
  assert.equal(late.statusCode, 403, late.body)
  assert.equal(b.calls.length, 0)
})

test('an edit is refused at once when artifact storage is already full', async (t) => {
  const b = await broker(t, { artifactBytes: 2000 })
  const ref = (await b.stage(picture(1))).json()
  const db = b.db()
  t.after(() => db.close())
  // References count toward no artifact limit; artifacts already kept do.
  db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?)').run('art_filler', b.connection, 'nobody', Date.now() + 3600000, 'x'.repeat(2000))
  const res = await b.call({ model, prompt: 'x', references: [{ reference_id: ref.reference_id, sha256: ref.sha256 }] }, 'full')
  assert.equal(res.statusCode, 409)
  assert.equal(b.calls.length, 0)
})

test('a prompt with hidden characters is refused for generate and for edit, before approval and the provider', async (t) => {
  const b = await broker(t)
  const both = await b.agent([op, 'gemini.image.generate'])
  const ref = (await b.stage(picture(1), undefined, both)).json()
  const references = [{ reference_id: ref.reference_id, sha256: ref.sha256 }]
  const argsFor = (operation: string, prompt: string): Record<string, unknown> =>
    operation === op ? { model, prompt, references } : { model, prompt }
  const db = b.db()
  t.after(() => db.close())
  let n = 0
  for (const operation of [op, 'gemini.image.generate'])
    for (const prompt of ['Caption: \u202Edesrever', 'zero\u200Bwidth']) {
      const res = await b.invoke(operation, argsFor(operation, prompt), 'hidden-' + n++, both)
      assert.equal(res.statusCode, 422, operation + ' ' + JSON.stringify(prompt) + ': ' + res.body)
    }
  assert.equal(db.prepare('SELECT count(*) AS n FROM runs').get()!.n, 0)
  assert.equal(b.calls.length, 0)
  // An ordinary prompt over several lines still goes to the owner.
  for (const operation of [op, 'gemini.image.generate']) {
    const res = await b.invoke(operation, argsFor(operation, 'First line\nSecond line\r\n\tindented'), 'plain-' + operation, both)
    assert.equal(res.json().status, 'approval_required', res.body)
  }
})

test('an upload over the limit, of unknown length or without a bearer is refused before its body is read', async (t) => {
  const b = await broker(t)
  const port = Number(new URL(await b.listen()).port)
  // Only the request head is sent. An answer that waited for the body would never come, and the socket times out.
  const head = (extra: string[]) =>
    new Promise<string>((resolve) => {
      const socket = connect(port, '127.0.0.1')
      let text = ''
      socket.setTimeout(5000, () => socket.destroy())
      socket.on('data', (d: Buffer) => {
        text += d.toString('latin1')
        if (text.includes('\r\n\r\n')) socket.destroy()
      })
      socket.on('error', () => {})
      socket.on('close', () => resolve(text))
      socket.write(
        [
          'POST /v1/gemini/references?connection_id=' + b.connection + '&sha256=' + 'a'.repeat(64) + ' HTTP/1.1',
          'Host: 127.0.0.1',
          'Content-Type: image/png',
          'OpenPassword-Protocol-Version: 1',
          ...extra,
        ].join('\r\n') + '\r\n\r\n',
      )
    })
  const bearer = 'Authorization: ' + b.headers.authorization
  assert.match(await head([bearer, 'Content-Length: 3000000']), /^HTTP\/1\.1 413 /)
  assert.match(await head([bearer, 'Content-Length: 524289']), /^HTTP\/1\.1 413 /)
  assert.match(await head([bearer, 'Transfer-Encoding: chunked']), /^HTTP\/1\.1 413 /)
  assert.match(await head(['Content-Length: 3000000']), /^HTTP\/1\.1 401 /)
  assert.match(await head(['Authorization: Bearer not-a-grant', 'Content-Length: 2000']), /^HTTP\/1\.1 401 /)
  // With the body sent as well, the answers are the same.
  assert.equal((await b.stage(picture(1, 600000))).statusCode, 413)
  assert.equal((await b.stage(picture(1), undefined, { 'openpassword-protocol-version': '1' })).statusCode, 401)
  const db = b.db()
  t.after(() => db.close())
  assert.equal(db.prepare('SELECT count(*) AS n FROM gemini_references').get()!.n, 0)
})

test('a staged image is stored only sealed: neither its bytes nor their base64 are in the vault files', async (t) => {
  const b = await broker(t)
  // Random bytes, so that no run of them could appear in the store by chance.
  const image = Buffer.concat([signature, randomBytes(4000)])
  const staged = await b.stage(image)
  assert.equal(staged.statusCode, 201)
  const db = b.db()
  t.after(() => db.close())
  const row = db.prepare('SELECT * FROM gemini_references WHERE id=?').get(staged.json().reference_id)!
  const text = JSON.stringify(row),
    encoded = image.toString('base64')
  assert.equal(text.includes(encoded.slice(16, 80)), false)
  assert.equal(Buffer.from(String(row.content)).includes(image.subarray(8, 72)), false)
  for (const file of ['vault.sqlite', 'vault.sqlite-wal'].map((f) => join(b.dir, f)).filter((f) => existsSync(f))) {
    const bytes = readFileSync(file)
    assert.equal(bytes.includes(image.subarray(8, 72)), false, file)
    assert.equal(bytes.includes(Buffer.from(encoded.slice(16, 80))), false, file)
  }
})

test('a reference whose expiry is the present moment has expired, for reuse and for use alike', () => {
  const sealed = (v: unknown) => JSON.stringify(v)
  const opened = (v: string): unknown => JSON.parse(v)
  const scope = { tenant: 'default', actor: 'grant-1', conn: 'conn-1' }
  const image = picture(1)
  const refused = (status: number) => (e: unknown) => e instanceof Refusal && e.statusCode === status
  // Each case has its own store, so that the first request at the boundary is the one that decides.
  const start = () => {
    const db = new DatabaseSync(':memory:')
    let now = 1_000_000
    const refs = geminiReferences(db, sealed, opened, () => now)
    const first = refs.stage(scope, image, sha(image)).reference
    assert.equal(Date.parse(first.expires_at), now + 3600000)
    const named = [{ reference_id: first.reference_id, sha256: first.sha256 }]
    const at = (t: number) => {
      now = t
    }
    return { db, refs, first, named, at, expiry: Date.parse(first.expires_at) }
  }
  // One moment before: reuse and use both find it.
  const before = start()
  before.at(before.expiry - 1)
  assert.deepEqual(before.refs.stage(scope, image, sha(image)).reference, before.first)
  assert.equal(before.refs.resolve(scope, before.named)[0].reference_id, before.first.reference_id)
  before.db.close()
  // At the moment itself, restaging makes a new reference ...
  const reuse = start()
  reuse.at(reuse.expiry)
  const fresh = reuse.refs.stage(scope, image, sha(image)).reference
  assert.notEqual(fresh.reference_id, reuse.first.reference_id)
  assert.equal(Date.parse(fresh.expires_at), reuse.expiry + 3600000)
  assert.throws(() => reuse.refs.resolve(scope, reuse.named), refused(403))
  reuse.db.close()
  // ... and an edit naming it is refused.
  const use = start()
  use.at(use.expiry)
  assert.throws(() => use.refs.resolve(scope, use.named), refused(403))
  assert.equal(Number(use.db.prepare('SELECT count(*) AS n FROM gemini_references').get()!.n), 0)
  use.db.close()
  // The sweep keeps the same boundary.
  const swept = start()
  assert.equal(swept.refs.sweep(swept.expiry - 1), 0)
  assert.equal(swept.refs.sweep(swept.expiry), 1)
  swept.db.close()
})

import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { connect } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { service } from '../server/service.ts'
import { handover, HandoverError, usageNumbers } from '../server/handover.ts'
import { releaseWhenAsked } from '../server/hold.ts'
import { releasing, type Release, type Stranded } from '../server/release.ts'

const first = 'data: {"choices":[]}\n\n'
const last = 'data: {"usage":{"prompt_tokens":2,"completion_tokens":3}}\n\ndata: [DONE]\n\n'
const request = { model: 'example', max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'Hi' }] }

// A provider whose replies stay open until the test ends them.
function provider() {
  const replies: { finish: () => void }[] = []
  const transport: typeof fetch = async (_input, init) => {
    const text = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(text.encode(first))
        let over = false
        replies.push({
          finish() {
            over = true
            controller.enqueue(text.encode(last))
            controller.close()
          },
        })
        init?.signal?.addEventListener('abort', () => {
          if (!over) controller.error(new Error('aborted'))
          over = true
        })
      },
    })
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  }
  return { replies, transport }
}

async function setup(t: TestContext, streamMs = 20000, settleMs = 10000) {
  const root = mkdtempSync(join(tmpdir(), 'op-handover-'))
  const vault = join(root, 'vault'),
    files = join(root, 'handover')
  const upstream = provider()
  const brokers: ReturnType<typeof service>[] = []
  t.after(async () => {
    for (const api of brokers.reverse()) await api.close()
    rmSync(root, { recursive: true, force: true })
  })
  const start = () => {
    const api = service(vault, undefined, upstream.transport, undefined, undefined, {
      held: true,
      handover: { dir: files, streamMs, settleMs },
    })
    brokers.push(api)
    return api
  }
  const old = start()
  const origin = await old.listen({ host: '127.0.0.1', port: 0 })
  const login = await old.inject({
    method: 'POST',
    url: '/admin/login',
    payload: { token: readFileSync(join(vault, 'operator.token'), 'utf8') },
  })
  const cookie = String(login.headers['set-cookie']).split(';')[0]
  const post = async (url: string, payload: object) =>
    (await old.inject({ method: 'POST', url, payload, headers: { cookie } })).json()
  const c = await post('/admin/connections', {
    provider: 'openai',
    label: 'Model account',
    external_identity: 'research',
    secret: 'test-token',
  })
  const g = await post('/admin/grants', {
    label: 'App',
    connection_id: c.connection_id,
    operations: ['openai.chat'],
    hours: 1,
    model_lease: {
      model: 'example',
      max_tokens: 10,
      calls: 5,
      tariff: {
        source: 'https://example.invalid/pricing',
        as_of: '2026-11-22',
        budget_micro_usd: 100000,
        input: 1000000,
        output: 2000000,
      },
    },
  })
  const headers = (key: string) => ({
    authorization: 'Bearer ' + g.access_token,
    'content-type': 'application/json',
    'idempotency-key': key,
  })
  const chat = (key: string) =>
    fetch(origin + '/v1/chat/completions', { method: 'POST', headers: headers(key), body: JSON.stringify(request) })
  // A reply whose first part has arrived.
  async function running(key: string) {
    const response = await chat(key)
    assert.equal(response.status, 200)
    const reader = response.body!.getReader()
    let text = Buffer.from((await reader.read()).value!).toString()
    return async () => {
      for (;;) {
        const part = await reader.read()
        if (part.done) return text
        text += Buffer.from(part.value).toString()
      }
    }
  }
  function look<T>(read: (db: DatabaseSync) => T) {
    const db = new DatabaseSync(join(vault, 'vault.sqlite'))
    try {
      db.exec('PRAGMA busy_timeout=5000')
      return read(db)
    } finally {
      db.close()
    }
  }
  const calls = () =>
    look((db) =>
      db
        .prepare(
          'SELECT r.state AS run,c.state AS charge,c.charged FROM runs r JOIN model_charges c ON c.execution=r.id ORDER BY r.created,r.id',
        )
        .all()
        .map((row) => ({ ...row })),
    )
  const outcomes = () =>
    look((db) =>
      Number(db.prepare("SELECT count(*) AS n FROM events WHERE action LIKE 'openai.chat · %'").get()!.n),
    )
  const release = (api: ReturnType<typeof service>) => api.getDecorator<Release>('release')()
  const serve = (api: ReturnType<typeof service>) => api.getDecorator<() => void>('serveHandover')()
  return { root, origin, vault, files, old, start, upstream, chat, running, calls, outcomes, release, serve, look }
}
const until = async (done: () => boolean) => {
  for (let tries = 0; !done(); tries++) {
    assert.ok(tries < 500, 'did not happen in time')
    await sleep(20)
  }
}

test('a reply finishes after the handover and its cost is recorded exactly once, by the next broker', async (t) => {
  const b = await setup(t)
  const rest = await b.running('one')
  const released = await b.release(b.old)
  assert.equal(released.running, 1)
  assert.equal((await b.old.inject('/health')).json().status, 'released')
  const log = join(b.vault, 'vault.sqlite-wal')
  assert.ok(!existsSync(log) || statSync(log).size === 0)
  const next = b.start()
  await next.ready()
  assert.deepEqual(b.calls(), [{ run: 'running', charge: 'reserved', charged: null }])
  b.serve(next)
  b.upstream.replies[0].finish()
  assert.equal(await rest(), first + last)
  await released.finished
  await until(() => b.calls()[0].run === 'confirmed')
  assert.deepEqual(b.calls(), [{ run: 'confirmed', charge: 'settled', charged: 8 }])
  await until(() => readdirSync(b.files).length === 0)
  assert.equal(b.outcomes(), 1)
  const event = b.look((db) => db.prepare('SELECT status,outcome,output_tokens FROM consumption_events').get())
  assert.deepEqual({ ...event }, { status: 200, outcome: 'confirmed', output_tokens: 3 })
})

test('a result delivered twice, or found again after a stop, is recorded once', async (t) => {
  const b = await setup(t)
  const rest = await b.running('one')
  const released = await b.release(b.old)
  b.upstream.replies[0].finish()
  await rest()
  await released.finished
  const name = readdirSync(b.files).find((file) => file.endsWith('.settle.json'))!
  const copy = readFileSync(join(b.files, name), 'utf8')
  assert.doesNotMatch(copy, /test-token|Bearer/)
  const next = b.start()
  await next.ready()
  b.serve(next)
  assert.deepEqual(b.calls(), [{ run: 'confirmed', charge: 'settled', charged: 8 }])
  writeFileSync(join(b.files, name), copy, { mode: 0o600 })
  await until(() => !existsSync(join(b.files, name)))
  assert.equal(b.outcomes(), 1)
  assert.deepEqual(b.calls(), [{ run: 'confirmed', charge: 'settled', charged: 8 }])
})

test('a released broker writes nothing to the vault and refuses what arrives', async (t) => {
  const b = await setup(t)
  const released = await b.release(b.old)
  await released.finished
  const before = b.look((db) => Number(db.prepare('SELECT count(*) AS n FROM events').get()!.n))
  const refused = await b.old.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    payload: request,
    headers: { authorization: 'Bearer unused' },
  })
  assert.equal(refused.statusCode, 503)
  assert.equal(refused.json().code, 'broker_updating')
  assert.equal(refused.headers['retry-after'], '1')
  assert.equal(b.look((db) => Number(db.prepare('SELECT count(*) AS n FROM events').get()!.n)), before)
  assert.deepEqual(b.calls(), [])
})

test('a released broker stops sweeping staged reference images on its timer and leaves that to its successor', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const prepare = DatabaseSync.prototype.prepare
  let sweeps = 0,
    writes = 0
  t.mock.method(DatabaseSync.prototype, 'prepare', function (this: DatabaseSync, sql: string) {
    if (sql.startsWith('DELETE FROM gemini_references')) sweeps++
    if (/^\s*(INSERT|UPDATE|DELETE|REPLACE)\b[^;]*\bgemini_references\b/i.test(sql)) writes++
    return prepare.call(this, sql)
  })
  const b = await setup(t)
  // The sweep made when the broker started is not the timer's.
  sweeps = 0
  t.mock.timers.tick(60000)
  assert.ok(sweeps > 0, 'the serving broker sweeps on its timer')
  const released = await b.release(b.old)
  writes = 0
  t.mock.timers.tick(180000)
  await released.finished
  t.mock.timers.tick(180000)
  assert.equal(writes, 0)
})

test('a released broker stops clearing key deposits on its timer and leaves that to its successor', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const prepare = DatabaseSync.prototype.prepare
  let sweeps = 0
  t.mock.method(DatabaseSync.prototype, 'prepare', function (this: DatabaseSync, sql: string) {
    if (sql.startsWith("UPDATE connection_deposits SET value=''")) sweeps++
    return prepare.call(this, sql)
  })
  const b = await setup(t)
  t.mock.timers.tick(60000)
  assert.ok(sweeps > 0, 'the serving broker sweeps on its timer')
  const released = await b.release(b.old)
  sweeps = 0
  t.mock.timers.tick(180000)
  await released.finished
  t.mock.timers.tick(180000)
  assert.equal(sweeps, 0)
})

test('the released database connection itself refuses a write', async (t) => {
  const exec = DatabaseSync.prototype.exec
  const locked: DatabaseSync[] = []
  t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    if (sql === 'PRAGMA query_only=ON') locked.push(this)
    return exec.call(this, sql)
  })
  const b = await setup(t)
  const write = 'UPDATE store_format SET written=written WHERE id=1'
  const released = await b.release(b.old)
  assert.equal(locked.length, 1)
  assert.throws(() => locked[0].prepare(write).run(), /readonly/)
  await released.finished
})

// A connection the broker has accepted, collecting whatever it answers.
async function raw(origin: string) {
  const socket = connect(Number(new URL(origin).port), '127.0.0.1')
  const answer = { text: '' }
  socket.setEncoding('utf8')
  socket.on('data', (part: string) => (answer.text += part))
  socket.on('error', () => {})
  await new Promise((resolve) => socket.once('connect', resolve))
  return { socket, answer }
}
const unfinished = 'POST /admin/login HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n'

test('a request that arrives while the broker is releasing is refused before it can write', async (t) => {
  const b = await setup(t)
  const held = await raw(b.origin),
    late = await raw(b.origin)
  t.after(() => {
    held.socket.destroy()
    late.socket.destroy()
  })
  // Admitted, with its body still to come: the release waits for it.
  held.socket.write(unfinished)
  await sleep(200)
  const releasing = b.release(b.old)
  late.socket.write('GET /admin/workspace HTTP/1.1\r\nHost: localhost\r\n\r\n')
  await until(() => late.answer.text.includes('broker_updating'))
  assert.match(late.answer.text, /^HTTP\/1\.1 503 /)
  assert.equal(held.answer.text, '')
  held.socket.write('{}')
  await (await releasing).finished
  await until(() => held.answer.text.startsWith('HTTP/1.1 422 '))
})

test('a release that times out says that the broker cannot serve again', async (t) => {
  const b = await setup(t, 20000, 100)
  const held = await raw(b.origin)
  t.after(() => held.socket.destroy())
  held.socket.write(unfinished)
  await sleep(200)
  const error = (await b.release(b.old).then(
    () => assert.fail('it released'),
    (reason: unknown) => reason,
  )) as Stranded & { code?: string }
  assert.equal(error.code, 'handover_timeout')
  assert.ok(error.stranded)
  held.socket.write('{}')
  await error.stranded
  await until(() => held.answer.text.startsWith('HTTP/1.1 422 '))
})

test('a reply still running at the deadline is cut, says so, and is recorded with its charge held', async (t) => {
  const b = await setup(t, 300)
  const rest = await b.running('one')
  const released = await b.release(b.old)
  const next = b.start()
  await next.ready()
  b.serve(next)
  const text = await rest()
  assert.ok(text.startsWith(first))
  assert.match(text, /"code":"broker_update_interrupted"/)
  assert.doesNotMatch(text, /\[DONE\]/)
  await released.finished
  await until(() => b.calls()[0].run === 'ambiguous')
  assert.deepEqual(b.calls(), [{ run: 'ambiguous', charge: 'held', charged: null }])
  assert.equal(b.outcomes(), 1)
})

test('a second release is refused, and so is one while an earlier handover is unrecorded', async (t) => {
  const b = await setup(t)
  const rest = await b.running('one')
  const released = await b.release(b.old)
  const refused = (code: string) => (error: unknown) => error instanceof HandoverError && error.code === code
  await assert.rejects(b.release(b.old), refused('handover_repeated'))
  const next = b.start()
  await next.listen({ host: '127.0.0.1', port: 0 })
  b.serve(next)
  await assert.rejects(b.release(next), refused('handover_in_progress'))
  assert.equal((await next.inject('/health')).json().status, 'ok')
  b.upstream.replies[0].finish()
  await rest()
  await released.finished
  const again = await b.release(next)
  assert.equal(again.running, 0)
  await again.finished
})

test('a call whose released broker is gone is recorded as uncertain', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'op-handover-gone-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'vault'), { mode: 0o700 })
  const files = handover(join(root, 'handover'), join(root, 'vault'))
  const id = 'exec_00000000-0000-4000-8000-000000000000'
  files.announce({ pid: process.pid, deadline: Date.now() - 60000, executions: [id] })
  assert.equal(files.expected().size, 0)
  const recorded: string[] = []
  files.apply(
    () => true,
    (value) => recorded.push(value.execution + ' ' + value.outcome),
  )
  assert.deepEqual(recorded, [id + ' ambiguous'])
  assert.equal(files.unfinished(), false)
})

test('a result that cannot be read is set aside', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'op-handover-bad-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'vault'), { mode: 0o700 })
  const directory = join(root, 'handover')
  const files = handover(directory, join(root, 'vault'))
  const name = 'exec_00000000-0000-4000-8000-000000000000.settle.json'
  writeFileSync(join(directory, name), '{"execution":', { mode: 0o600 })
  files.apply(
    () => true,
    () => assert.fail('nothing to record'),
  )
  assert.deepEqual(readdirSync(directory), [name + '.refused'])
})

test('a handover directory inside the vault, or open to others, is refused', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'op-handover-dir-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const vault = join(root, 'vault')
  mkdirSync(vault, { mode: 0o700 })
  mkdirSync(join(root, 'open'))
  // Set after creation: the process's umask narrows the mode a directory is created with.
  chmodSync(join(root, 'open'), 0o755)
  for (const directory of [vault, join(vault, 'handover'), join(root, 'open')])
    assert.throws(
      () => handover(directory, vault),
      (error: unknown) => error instanceof HandoverError && error.code === 'handover_directory_unsafe',
    )
})

test('usage keeps its numbers and nothing else', () => {
  assert.deepEqual(usageNumbers({ prompt_tokens: 2, note: 'text', details: { cached: 1, list: [1] } }), {
    prompt_tokens: 2,
    note: null,
    details: { cached: 1, list: null },
  })
})

test('a serving broker releases when its hold file asks, and reports it', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'op-release-ask-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const hold = join(root, 'hold'),
    proof = join(root, 'proof')
  let asked = 0
  const release: Release = async () => {
    if (!asked++) throw new HandoverError('handover_in_progress')
    return { running: 2, finished: Promise.resolve() }
  }
  // One read per look: the file can be replaced or withdrawn between an exists check and a read.
  const report = () => {
    try {
      return JSON.parse(readFileSync(proof, 'utf8'))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw e
    }
  }
  writeFileSync(hold, 'release a')
  const done = releaseWhenAsked({ holdFile: hold, proofFile: proof, release, stop: new AbortController().signal })
  await until(() => report().status === 'refused')
  assert.deepEqual([report().attempt, report().code], ['a', 'handover_in_progress'])
  await sleep(100)
  assert.equal(asked, 1)
  writeFileSync(hold, 'release b')
  assert.equal(await done, true)
  assert.deepEqual([report().status, report().attempt, report().running], ['released', 'b', 2])
})

test('a broker that cannot serve again is to be closed once what it admitted is over', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'op-release-stranded-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const hold = join(root, 'hold')
  let over = false
  const release: Release = async () => {
    throw Object.assign(new HandoverError('handover_timeout'), {
      stranded: sleep(50).then(() => void (over = true)),
    })
  }
  writeFileSync(hold, 'release a')
  assert.equal(await releaseWhenAsked({ holdFile: hold, release, stop: new AbortController().signal }), true)
  assert.ok(over)
})

test('a release that fails while it stops accepting still strands the broker', async () => {
  const update = releasing(Fastify())
  const error: Stranded = await update
    .release({
      earlier: () => false,
      streamMs: 10,
      settleMs: 10,
      stopAccepting: () => {
        throw Error('could not stop accepting')
      },
      endWriters: async () => {},
      lock: () => assert.fail('the vault was let go of'),
    })
    .then(
      () => assert.fail('released'),
      (reason: Stranded) => reason,
    )
  assert.equal(error.message, 'could not stop accepting')
  assert.ok(error.stranded)
  await error.stranded
  assert.equal(update.phase(), 'releasing')
})

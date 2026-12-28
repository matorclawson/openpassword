import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { connect } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import Fastify from 'fastify'
import { activityFeed, type Waiting } from '../server/activity-feed.ts'
import { service } from '../server/service.ts'

test('the position moves when the list becomes truncated, though the items shown are the same', async (t) => {
  const api = Fastify(),
    db = new DatabaseSync(':memory:')
  t.after(() => api.close())
  let count = 500
  activityFeed(api, db, {
    owner: () => 'team',
    event: () => {},
    tx: (f) => f(),
    waiting: () => ({ list: Array.from({ length: count }, (_, n): Waiting => ({ kind: 'approval', key: [n], title: 'agent asks', at: n })), truncated: false }),
  })
  const read = async () => (await api.inject({ method: 'GET', url: '/activity' })).json()
  const full = await read()
  assert.deepEqual([full.open.length, full.truncated], [500, false])
  count = 501
  const over = await read()
  assert.deepEqual([over.open.length, over.truncated], [500, true])
  assert.deepEqual(over.open, full.open)
  assert.ok(over.watermark > full.watermark)
})

type Event = { event: string; id?: string; data: any }

// Reads server-sent events off a live connection, keeping heartbeats apart.
async function open(url: string, headers: Record<string, string> = {}) {
  const abort = new AbortController()
  const response = await fetch(url, { headers, signal: abort.signal })
  const reader = response.body!.getReader()
  let text = '',
    beats = 0,
    done = false
  const queue: Event[] = []
  async function pull() {
    // A stream that is cut off ends in an error rather than at an end.
    const chunk = await reader.read().catch(() => ({ done: true as const, value: undefined }))
    if (chunk.done) return (done = true)
    text += Buffer.from(chunk.value).toString()
    for (let end = text.indexOf('\n\n'); end >= 0; end = text.indexOf('\n\n')) {
      const block = text.slice(0, end)
      text = text.slice(end + 2)
      if (block === ':') {
        beats++
        continue
      }
      const field = (name: string) => block.split('\n').find((l) => l.startsWith(name + ': '))?.slice(name.length + 2)
      const id = field('id')
      queue.push({ event: field('event')!, ...(id ? { id } : {}), data: JSON.parse(field('data')!) })
    }
    return false
  }
  return {
    response,
    async next(): Promise<Event | undefined> {
      while (!queue.length && !done) await pull()
      return queue.shift()
    },
    async beat() {
      while (!beats && !done) await pull()
      return beats
    },
    close: () => abort.abort(),
  }
}

async function streaming(t: TestContext) {
  const api = Fastify(),
    db = new DatabaseSync(':memory:')
  const state = { keys: ['one'], truncated: false, signedIn: true }
  const feed = activityFeed(api, db, {
    owner: () => {
      if (!state.signedIn) throw Object.assign(Error('Unlock your workspace'), { statusCode: 401 })
      return 'team'
    },
    event: () => {},
    tx: (f) => f(),
    waiting: () => ({ list: state.keys.map((k, n): Waiting => ({ kind: 'approval', key: [k], title: k + ' asks', at: n })), truncated: state.truncated }),
    tickMs: 10,
    beatMs: 30,
  })
  t.after(async () => {
    feed.end()
    await api.close()
  })
  const url = (await api.listen({ port: 0, host: '127.0.0.1' })) + '/activity'
  return { api, feed, state, url, stream: url + '/stream' }
}

test('a stream states the list, then each change once, one position at a time', async (t) => {
  const s = await streaming(t)
  const a = await open(s.stream)
  t.after(a.close)
  assert.equal(a.response.headers.get('content-type'), 'text/event-stream')
  const hello = (await a.next())!
  assert.deepEqual([hello.event, hello.id, hello.data.schema, hello.data.account], ['hello', undefined, 'zeo.activity/v1', 'team'])
  const first = (await a.next())!
  const at = (seq: number) => hello.data.epoch + ':' + seq
  assert.deepEqual([first.event, first.id, first.data.open.map((i: any) => i.title)], ['snapshot', at(1), ['one asks']])

  s.state.keys = ['one', 'two']
  const added = (await a.next())!
  assert.deepEqual([added.event, added.id, added.data.seq, added.data.item.title, added.data.item.state], ['item', at(2), 2, 'two asks', 'open'])
  s.state.keys = ['one']
  const answered = (await a.next())!
  assert.deepEqual([answered.id, answered.data.item.id, answered.data.item.state], [at(3), added.data.item.id, 'resolved'])
  // The snapshot endpoint is at the same position.
  assert.equal((await (await fetch(s.url)).json()).watermark, 3)
  assert.ok((await a.beat()) > 0)

  // A returning reader is given what it missed, then what is open now.
  const back = await open(s.stream, { 'last-event-id': at(1) })
  t.after(back.close)
  const seen = [await back.next(), await back.next(), await back.next(), await back.next()]
  assert.deepEqual(seen.map((e) => [e!.event, e!.id]), [['hello', undefined], ['item', at(2)], ['item', at(3)], ['snapshot', at(3)]])
  // A position not reached, one from another epoch though its number is held, and nonsense are all told to start over.
  for (const last of [at(99), '00000000-0000-0000-0000-000000000000:2', '2', 'x']) {
    const lost = await open(s.stream, { 'last-event-id': last })
    t.after(lost.close)
    assert.deepEqual([(await lost.next())!.event, (await lost.next())!.event, (await lost.next())!.event], ['hello', 'reset', 'snapshot'])
  }

  // A list that becomes cut cannot be told change by change: the reader starts over.
  s.state.truncated = true
  assert.equal((await a.next())!.event, 'reset')
  const again = (await a.next())!
  assert.deepEqual([again.event, again.id, again.data.truncated], ['snapshot', at(4), true])
})

test('a stream ends with its authority, is limited in number, and ends when the broker stops', async (t) => {
  const s = await streaming(t)
  const held: Awaited<ReturnType<typeof open>>[] = []
  for (let n = 0; n < 8; n++) held.push(await open(s.stream))
  t.after(() => held.forEach((h) => h.close()))
  assert.equal((await fetch(s.stream)).status, 429)
  for (const h of held) {
    await h.next()
    await h.next()
  }
  s.state.signedIn = false
  for (const h of held) assert.equal(await h.next(), undefined)
  assert.equal((await fetch(s.stream)).status, 401)
  s.state.signedIn = true
  const last = await open(s.stream)
  t.after(last.close)
  await last.next()
  await last.next()
  s.feed.end()
  assert.equal(await last.next(), undefined)
  assert.equal((await fetch(s.stream)).status, 503)
})

test('an open stream does not keep the broker from draining or closing', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-stream-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const stop of ['drain', 'close']) {
    const api = service(join(dir, stop), 'http://localhost:3000')
    const login = await api.inject({ method: 'POST', url: '/admin/login', payload: { token: readFileSync(join(dir, stop, 'operator.token'), 'utf8') } })
    const cookie = String(login.headers['set-cookie']).split(';')[0]
    const url = await api.listen({ port: 0, host: '127.0.0.1' })
    const live = await open(url + '/activity/stream', { cookie })
    assert.equal((await live.next())!.event, 'hello')
    assert.equal((await live.next())!.event, 'snapshot')
    if (stop === 'drain') {
      api.getDecorator<() => void>('beginDrain')()
      assert.equal(await live.next(), undefined)
    }
    await api.close()
  }
})

test('a reader that takes nothing is cut off, holds its slot until it has closed, and does not delay the end', async (t) => {
  const s = await streaming(t)
  const { port, pathname } = new URL(s.stream)
  const connections = () => new Promise<number>((done) => s.api.server.getConnections((_, n) => done(n)))
  const stalled = () => {
    const socket = connect(Number(port), '127.0.0.1', () => socket.write('GET ' + pathname + ' HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'))
    socket.on('error', () => {})
    socket.pause()
    t.after(() => void socket.destroy())
  }
  const until = async (met: () => Promise<boolean>) => {
    for (const end = Date.now() + 20000; !(await met()); await delay(20)) assert.ok(Date.now() < end, 'timed out')
  }
  stalled()
  await until(async () => (await connections()) === 1)
  // Every look finds hundreds of new requests, until more is queued than a reader is allowed.
  let round = 0
  const churn = setInterval(() => (s.state.keys = Array.from({ length: 400 }, (_, n) => 'x'.repeat(150) + round + '-' + n)), 5)
  t.after(() => clearInterval(churn))
  const growing = setInterval(() => round++, 25)
  t.after(() => clearInterval(growing))
  await until(async () => (await connections()) === 0)
  clearInterval(churn)
  clearInterval(growing)

  // One that is behind, but not yet too far, is not waited for when the broker ends.
  stalled()
  await until(async () => (await connections()) === 1)
  s.feed.end()
  await until(async () => (await connections()) === 0)
})

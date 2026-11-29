import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { connect, type Socket } from 'node:net'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import Fastify from 'fastify'
import { heldClose } from '../server/held-close.ts'

const big = Buffer.alloc(16 * 1024 * 1024, 'a')
async function broker(t: TestContext) {
  const api = Fastify({ return503OnClosing: false })
  heldClose(api, 300)
  const gate = Promise.withResolvers<void>()
  const closing = Promise.withResolvers<void>()
  const entered: string[] = []
  api.addHook('onRequest', async (r) => void entered.push(r.url))
  api.addHook('preClose', async () => closing.resolve())
  api.get('/quick', async () => ({ ok: true }))
  api.get('/slow', async () => {
    await gate.promise
    return { slow: true }
  })
  api.get('/big', async (_r, reply) => reply.send(big))
  api.post('/body', async () => ({ ok: true }))
  await api.listen({ host: '127.0.0.1', port: 0 })
  const { port } = api.server.address() as { port: number }
  const sockets: Socket[] = []
  t.after(() => {
    gate.resolve()
    for (const socket of sockets) socket.destroy()
    return api.close()
  })
  async function client() {
    const socket = connect(port, '127.0.0.1')
    sockets.push(socket)
    const chunks: Buffer[] = []
    const closed = new Promise<void>((done) => socket.once('close', () => done()))
    socket.on('error', () => {})
    await once(socket, 'connect')
    return {
      socket,
      closed,
      read: () => socket.on('data', (chunk) => chunks.push(chunk)),
      text: () => Buffer.concat(chunks).toString('latin1'),
      send: (path: string, rest = '\r\n') => socket.write('GET ' + path + ' HTTP/1.1\r\nHost: x\r\n' + rest),
    }
  }
  async function until(condition: () => boolean) {
    for (let i = 0; !condition(); i++) {
      assert.ok(i < 1000, 'Timed out')
      await sleep(10)
    }
  }
  return { api, gate, closing: closing.promise, entered, client, until }
}
const within = async (promise: Promise<unknown>, ms: number) =>
  assert.ok(await Promise.race([promise.then(() => true), sleep(ms, false, { ref: false })]), 'Still open')

test('closing ends a request that never arrives in full, on a new and on a reused connection', async (t) => {
  const b = await broker(t)
  const body = await b.client()
  body.read()
  body.socket.write('POST /body HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 20\r\n\r\n{"a"')
  const reused = await b.client()
  reused.read()
  reused.send('/quick')
  await b.until(() => reused.text().includes('"ok":true'))
  reused.socket.write('GET /quick HTTP/1.1\r\nHo')
  const silent = await b.client()
  silent.read()
  const probe = await b.client()
  probe.read()
  probe.send('/quick', 'Connection: close\r\n\r\n')
  await probe.closed // every earlier connection has been accepted
  const closed = b.api.close()
  await within(Promise.all([body.closed, reused.closed, silent.closed, closed]), 5000)
})

test('closing finishes whole requests past the deadline, and one reply never cuts another', async (t) => {
  const b = await broker(t)
  const late = await b.client()
  const slow = await b.client()
  slow.read()
  slow.send('/slow')
  await b.until(() => b.entered.includes('/slow'))
  const closed = b.api.close()
  await b.closing
  // Asked for while closing, and not read yet: most of the reply waits in the broker.
  late.send('/big')
  await b.until(() => b.entered.includes('/big'))
  await sleep(600)
  b.gate.resolve()
  await within(slow.closed, 5000)
  assert.match(slow.text(), /^HTTP\/1\.1 200 [\s\S]*"slow":true/)
  assert.match(slow.text(), /connection: close/i)
  late.read()
  await within(Promise.all([late.closed, closed]), 20000)
  const reply = late.text()
  assert.equal(reply.length - reply.indexOf('\r\n\r\n') - 4, big.length)
})

test('closing delivers a reply completed before it began, and ends an idle connection at once', async (t) => {
  const b = await broker(t)
  const idle = await b.client()
  idle.read()
  idle.send('/quick')
  await b.until(() => idle.text().includes('"ok":true'))
  const unread = await b.client()
  unread.send('/big')
  await b.until(() => b.entered.includes('/big'))
  await sleep(100)
  const closed = b.api.close()
  await within(idle.closed, 200) // well before the deadline
  await sleep(600)
  unread.read()
  await within(Promise.all([unread.closed, closed]), 20000)
  const reply = unread.text()
  assert.equal(reply.length - reply.indexOf('\r\n\r\n') - 4, big.length)
})

test('closing answers every request a connection has already sent', async (t) => {
  const b = await broker(t)
  const both = await b.client()
  both.read()
  both.socket.write('GET /slow HTTP/1.1\r\nHost: x\r\n\r\nGET /quick HTTP/1.1\r\nHost: x\r\n\r\n')
  await b.until(() => b.entered.includes('/slow') && b.entered.includes('/quick'))
  const closed = b.api.close()
  await b.closing
  b.gate.resolve()
  await within(Promise.all([both.closed, closed]), 5000)
  assert.match(both.text(), /"slow":true[\s\S]*"ok":true/)
})

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { Agent, request, type IncomingMessage, type ServerResponse } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { createInterface } from 'node:readline'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { consoleServer } from '../server/console-server.ts'
import { listenServer } from '../server/listen.ts'

// `/stream` answers in two parts, the second when the test says so. Any other path is answered at once.
async function open(t: TestContext, limits: { drainMs?: number; intakeMs?: number } = {}) {
  const streams: ServerResponse[] = []
  const web = consoleServer(async (incoming, response) => {
    if (incoming.url === '/broken') throw Error('broken on purpose')
    // The three ways to hand headers to `writeHead`.
    const connection = ['Connection', 'keep-alive']
    if (incoming.url === '/object') return response.writeHead(200, { Connection: 'keep-alive', 'X-Kept': 'yes' }).end()
    if (incoming.url === '/flat') return response.writeHead(200, [...connection, 'X-Kept', 'yes']).end()
    if (incoming.url === '/pairs') return response.writeHead(200, [connection, ['X-Kept', 'yes']]).end()
    if (incoming.url !== '/stream') return response.end('short')
    // As a proxied answer does, this one brings its own Connection header.
    response.setHeader('connection', 'keep-alive')
    response.write('first;')
    streams.push(response)
  }, limits)
  await listenServer(web.server, false, 0)
  t.after(async () => {
    web.server.closeAllConnections()
    await web.close()
  })
  return { ...web, streams, port: (web.server.address() as AddressInfo).port }
}
function get(port: number, path: string, agent: Agent | false = false) {
  return new Promise<{ response: IncomingMessage; text: () => string; ended: Promise<boolean> }>((done, failed) => {
    const outgoing = request({ host: '127.0.0.1', port, path, agent }, (response) => {
      let text = ''
      response.setEncoding('utf8').on('data', (chunk) => (text += chunk))
      // True for an answer that arrived whole, false for one that was cut.
      const ended = new Promise<boolean>((over) => response.on('close', () => over(response.complete)))
      response.on('error', () => {})
      done({ response, text: () => text, ended })
    })
    outgoing.on('error', failed)
    outgoing.end()
  })
}
const within = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise, sleep(ms, undefined, { ref: false }).then(() => Promise.reject(Error('Too slow')))])

test('a closing console refuses new connections and lets an open stream finish', async (t) => {
  const web = await open(t)
  const stream = await get(web.port, '/stream')
  const closing = web.close()
  let closed = false
  void closing.then(() => (closed = true))
  await assert.rejects(get(web.port, '/short'), { code: 'ECONNREFUSED' })
  await sleep(200)
  assert.equal(closed, false)
  web.streams[0].end('second')
  assert.equal(await within(stream.ended, 5000), true)
  assert.equal(stream.text(), 'first;second')
  await within(closing, 5000)
})

test('a stream past the deadline is cut, and the console closes', async (t) => {
  const web = await open(t, { drainMs: 300 })
  const stream = await get(web.port, '/stream')
  const began = Date.now()
  await within(web.close(), 5000)
  assert.ok(Date.now() - began >= 250)
  assert.equal(await within(stream.ended, 5000), false)
  assert.equal(stream.text(), 'first;')
})

test('an idle kept-alive connection does not hold a closing console', async (t) => {
  const web = await open(t)
  const agent = new Agent({ keepAlive: true })
  t.after(() => agent.destroy())
  const answer = await get(web.port, '/short', agent)
  assert.equal(answer.response.headers.connection, 'keep-alive')
  assert.equal(await answer.ended, true)
  await within(web.close(), 5000)
})

for (const path of ['/short', '/object', '/flat', '/pairs'])
  test('the last answer on a connection says that it is the last: ' + path, async (t) => {
    const web = await open(t)
    // Accepted, with its request still to come.
    const early = connect(web.port, '127.0.0.1')
    t.after(() => void early.destroy())
    let answer = ''
    early.setEncoding('utf8').on('data', (chunk) => (answer += chunk))
    const ended = once(early, 'close')
    await once(early, 'connect')
    // A later connection that is answered shows that the earlier one was accepted.
    assert.equal((await get(web.port, '/short')).response.statusCode, 200)
    const closing = web.close()
    early.write('GET ' + path + ' HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')
    await within(ended, 5000)
    assert.match(answer, /^HTTP\/1\.1 200 /)
    assert.match(answer, /\r\nconnection: close\r\n/i)
    assert.doesNotMatch(answer, /keep-alive/i)
    if (path !== '/short') assert.match(answer, /\r\nx-kept: yes\r\n/i)
    await within(closing, 5000)
  })

test('a failed request is answered and the console keeps serving', async (t) => {
  t.mock.method(console, 'error', () => {})
  const web = await open(t)
  assert.equal((await get(web.port, '/broken')).response.statusCode, 500)
  assert.equal((await get(web.port, '/short')).response.statusCode, 200)
})

const fixture = (name: string) => fileURLToPath(new URL('./fixtures/' + name, import.meta.url))

test('a stop signal delivered again does not end a console that is still finishing a call', async (t) => {
  const child = spawn(process.execPath, ['--import', 'tsx', fixture('stopping-console.ts')], {
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const exited = once(child, 'exit')
  t.after(() => void child.kill('SIGKILL'))
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const port = Number((await within(lines.next(), 40000)).value)
  const stream = await get(port, '/stream')
  child.kill('SIGTERM')
  // Refused connections show that the first signal has been handled.
  const refused = async () => {
    for (;;) {
      try {
        await (await get(port, '/short')).ended
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') return
      }
      await sleep(20)
    }
  }
  await within(refused(), 5000)
  child.kill('SIGTERM')
  child.kill('SIGINT')
  await sleep(300)
  assert.deepEqual([child.exitCode, child.signalCode], [null, null])
  child.stdin.end('finish\n')
  assert.equal(await within(stream.ended, 5000), true)
  assert.equal(stream.text(), 'first;second')
  assert.deepEqual(await within(exited, 5000), [0, null])
})
async function holder(t: TestContext, address: string) {
  const child = spawn(
    'python3',
    [fixture('hold-socket.py'), address, process.execPath, '--import', 'tsx', fixture('held-console.ts')],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  )
  const exited = new Promise((done) => child.once('close', done))
  t.after(async () => {
    child.stdin.end()
    await exited
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => String((await within(lines.next(), 40000)).value)
  const port = Number(await next())
  return {
    port,
    start: () => (child.stdin.write('start\n'), next()),
    stop: () => (child.stdin.write('stop\n'), next()),
  }
}

test('a connection made between two consoles waits for the second', async (t) => {
  const held = await holder(t, '127.0.0.1')
  assert.equal(await held.start(), 'ready')
  const pid = async () => {
    const answer = await get(held.port, '/')
    await answer.ended
    return answer.text()
  }
  const first = await pid()
  assert.equal(await held.stop(), '0')
  const queued = pid()
  let answered = false
  void queued.then(
    () => (answered = true),
    () => (answered = true),
  )
  await sleep(500)
  assert.equal(answered, false)
  assert.equal(await held.start(), 'ready')
  assert.notEqual(await within(queued, 5000), first)
  assert.equal(await held.stop(), '0')
})

test('a console refuses a handed socket away from the loopback address', async (t) => {
  const held = await holder(t, '0.0.0.0')
  assert.equal(await held.start(), 'listen_socket_foreign')
})

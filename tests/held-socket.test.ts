import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { Agent, request } from 'node:http'
import { connect } from 'node:net'
import { once } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const fixture = (name: string) => fileURLToPath(new URL('./fixtures/' + name, import.meta.url))
async function holder(t: TestContext, address: string) {
  const dir = mkdtempSync(join(tmpdir(), 'op-held-'))
  const child = spawn(
    'python3',
    [fixture('hold-socket.py'), address, process.execPath, '--import', 'tsx', fixture('held-broker.ts'), dir],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  )
  const exited = new Promise((done) => child.once('close', done))
  t.after(async () => {
    child.stdin.end()
    await exited
    rmSync(dir, { recursive: true, force: true })
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => {
    const line = await Promise.race([lines.next(), sleep(40000, undefined, { ref: false })])
    if (!line) throw Error('The holder did not answer')
    return String(line.value)
  }
  const port = Number(await next())
  return {
    dir,
    port,
    start: () => (child.stdin.write('start\n'), next()),
    stop: () => (child.stdin.write('stop\n'), next()),
  }
}
// One connection per request, so that every answer shows who accepted it.
function call(
  port: number,
  path: string,
  headers: Record<string, string> = {},
  body?: object,
  agent: Agent | false = false,
) {
  return new Promise<{ status: number; cookie: string; body: any }>((done, failed) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: body ? 'POST' : 'GET',
        agent,
        headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
      },
      (res) => {
        let text = ''
        res.on('data', (chunk) => (text += chunk))
        res.on('end', () =>
          done({
            status: res.statusCode!,
            cookie: String(res.headers['set-cookie'] ?? '').split(';')[0],
            body: JSON.parse(text),
          }),
        )
        res.on('error', failed)
      },
    )
    req.on('error', failed)
    req.setTimeout(30000, () => req.destroy(Error('No answer')))
    req.end(body && JSON.stringify(body))
  })
}

test('a held socket carries callers across a broker restart', async (t) => {
  const held = await holder(t, '127.0.0.1')
  assert.equal(await held.start(), 'ready')
  const token = readFileSync(join(held.dir, 'operator.token'), 'utf8')
  const login = await call(held.port, '/admin/login', {}, { token })
  assert.equal(login.status, 200)
  const headers = { cookie: login.cookie }
  const { cursor } = (await call(held.port, '/admin/activity', headers)).body

  // A waiting reader is answered when the broker closes, long before its own 20 seconds.
  const began = Date.now()
  // On a kept-alive connection, as a proxy would send it.
  const proxy = new Agent({ keepAlive: true })
  t.after(() => proxy.destroy())
  const waiting = call(held.port, '/admin/activity?after=' + cursor + '&wait=20000', headers, undefined, proxy)
  for (let attempt = 0; !existsSync(join(held.dir, 'waiting')); attempt++) {
    assert.ok(attempt < 1000, 'The waiting read did not arrive')
    await sleep(10)
  }
  // A connection the broker has accepted, with its request still to come. The later answer shows it was accepted.
  const early = connect(held.port, '127.0.0.1')
  t.after(() => void early.destroy())
  let answer = ''
  early.setEncoding('utf8').on('data', (chunk) => (answer += chunk))
  const ended = once(early, 'close')
  ended.catch(() => {}) // awaited below; a failure before then must not go unhandled
  await once(early, 'connect')
  // And one that never sends anything, which must not hold the broker open.
  const mute = connect(held.port, '127.0.0.1')
  t.after(() => void mute.destroy())
  mute.on('error', () => {})
  await once(mute, 'connect')
  assert.equal((await call(held.port, '/health')).status, 200)
  const stopping = held.stop()
  stopping.catch(() => {})
  assert.equal((await waiting).status, 200)
  early.write('GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')
  const closed = await Promise.race([ended.then(() => true), sleep(10000, false, { ref: false })])
  assert.ok(closed, 'The accepted connection was not finished')
  assert.match(answer, /^HTTP\/1\.1 200 /)
  assert.equal(await stopping, '0')
  assert.ok(Date.now() - began < 15000)

  // With no broker at all, a connection waits and the next broker answers it with the same session.
  const queued = call(held.port, '/admin/workspace', headers)
  let answered = false
  void queued.then(
    () => (answered = true),
    () => (answered = true),
  )
  await sleep(500)
  assert.equal(answered, false)
  assert.equal(await held.start(), 'ready')
  assert.equal((await queued).status, 200)

  // Under steady requests, a restart refuses none.
  let running = true
  const statuses: (number | string)[] = []
  const load = (async () => {
    const sent: Promise<unknown>[] = []
    while (running) {
      sent.push(
        call(held.port, '/admin/workspace', headers).then(
          (r) => statuses.push(r.status),
          (e) => statuses.push(String(e.code ?? e.message)),
        ),
      )
      await sleep(20)
    }
    await Promise.all(sent)
  })()
  try {
    await sleep(300)
    assert.equal(await held.stop(), '0')
    assert.equal(await held.start(), 'ready')
    await sleep(300)
  } finally {
    running = false
    await load
  }
  assert.ok(statuses.length > 20)
  assert.deepEqual([...new Set(statuses)], [200])
  assert.equal(await held.stop(), '0')
})

test('a handed socket away from the loopback address is refused', async (t) => {
  const held = await holder(t, '0.0.0.0')
  assert.equal(await held.start(), 'listen_socket_foreign')
})

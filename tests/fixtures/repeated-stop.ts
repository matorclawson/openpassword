// Starts the broker entry itself, stops it while a request is still arriving, repeats the stop, and reports what it did.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { connect, createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const within = <T>(promise: Promise<T>, ms: number, what: string) =>
  Promise.race([promise, sleep(ms, undefined, { ref: false }).then(() => Promise.reject(Error('Too slow: ' + what)))])
async function freePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  server.close()
  await once(server, 'close')
  return port
}
// True only for a connection that is refused. One that neither opens nor fails within a second counts as not refused.
const refused = (port: number) =>
  new Promise<boolean>((answer) => {
    const probe = connect(port, '127.0.0.1')
    const over = (result: boolean) => (probe.destroy(), answer(result))
    probe.setTimeout(1000, () => over(false))
    probe.on('connect', () => over(false))
    probe.on('error', (error: NodeJS.ErrnoException) => over(error.code === 'ECONNREFUSED'))
  })
// Asks until the answer is yes. The asking itself ends at the deadline, or once it can no longer come true.
async function until(done: () => boolean | Promise<boolean>, lost: () => boolean, what: string) {
  const end = Date.now() + 5000
  while (!(await done())) {
    if (lost()) throw Error('Ended while waiting for: ' + what)
    if (Date.now() > end) throw Error('Too slow: ' + what)
    await sleep(10)
  }
}

export async function repeatedStop() {
  const home = mkdtempSync(join(tmpdir(), 'op-stop-')),
    port = await freePort()
  // Only what this broker is given here: no held socket, hold file or handover. NODE_ENV is the shipped unit's.
  const env = {
    NODE_ENV: 'production' as const,
    PATH: process.env.PATH,
    HOME: home,
    OPENPASSWORD_HOME: home,
    OPENPASSWORD_PORT: String(port),
  }
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/main.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const exited = once(child, 'exit')
  const gone = () => child.exitCode !== null || child.signalCode !== null
  let caller: ReturnType<typeof connect> | undefined
  try {
    const listening = async () => {
      for await (const line of createInterface({ input: child.stdout }))
        if (line.includes('broker is listening')) return
      throw Error('The broker ended before it listened')
    }
    await within(listening(), 40000, 'start')
    // The output has to be read to its end, or the broker could block on it.
    child.stdout.resume()
    caller = connect(port, '127.0.0.1')
    let answer = ''
    caller.setEncoding('utf8').on('data', (chunk) => (answer += chunk))
    caller.on('error', () => {})
    // Never rejects: a failed connection also closes.
    const ended = new Promise<void>((done) => caller!.once('close', () => done()))
    await within(once(caller, 'connect'), 5000, 'connection')
    caller.write(
      'POST /v1/device/token/refresh HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nContent-Type: application/json\r\n' +
        // Without the protocol header the broker refuses at once, and nothing would be left to finish.
        'OpenPassword-Protocol-Version: 1\r\nContent-Length: 2\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n{',
    )
    // `100 Continue` shows that the broker has the request.
    await until(
      () => answer.includes(' 100 '),
      () => gone() || caller!.closed,
      'request',
    )
    child.kill('SIGTERM')
    // Refused connections show that the first signal has been handled.
    await until(() => refused(port), gone, 'closing')
    child.kill('SIGTERM')
    child.kill('SIGINT')
    await sleep(300)
    const running = !gone()
    const final = /\r\n\r\nHTTP\/1\.1 (\d{3}) /
    if (running && final.test(answer)) throw Error('The broker answered before the request had arrived')
    caller.write('}')
    await within(ended, 5000, 'answer')
    const [code, signal] = await within(exited, 10000, 'exit')
    return {
      running_after_repeat: running,
      // 422: the whole body was read and found to lack its field.
      answered: final.exec(answer)?.[1] === '422',
      exit: (code ?? signal) as number | string,
    }
  } finally {
    caller?.destroy()
    child.kill('SIGKILL')
    rmSync(home, { recursive: true, force: true })
  }
}

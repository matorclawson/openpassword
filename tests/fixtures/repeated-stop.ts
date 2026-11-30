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
const refused = (port: number) =>
  new Promise<boolean>((answer) => {
    const probe = connect(port, '127.0.0.1')
    probe.on('connect', () => (probe.destroy(), answer(false)))
    probe.on('error', () => answer(true))
  })

export async function repeatedStop() {
  const home = mkdtempSync(join(tmpdir(), 'op-stop-')),
    port = await freePort()
  // Only what this broker is given here: no held socket, hold file or handover.
  const env = { PATH: process.env.PATH, HOME: home, OPENPASSWORD_HOME: home, OPENPASSWORD_PORT: String(port) }
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/main.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const exited = once(child, 'exit')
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
    const ended = once(caller, 'close')
    await once(caller, 'connect')
    caller.write(
      'POST /v1/device/token/refresh HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nContent-Type: application/json\r\n' +
        'Content-Length: 2\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n{',
    )
    // `100 Continue` shows that the broker has the request.
    const arrived = async () => {
      while (!answer.includes(' 100 ')) await sleep(10)
    }
    await within(arrived(), 5000, 'request')
    child.kill('SIGTERM')
    // Refused connections show that the first signal has been handled.
    const closing = async () => {
      while (!(await refused(port))) await sleep(20)
    }
    await within(closing(), 5000, 'closing')
    child.kill('SIGTERM')
    child.kill('SIGINT')
    await sleep(300)
    const running = child.exitCode === null && child.signalCode === null
    caller.write('}')
    await within(ended, 5000, 'answer')
    const [code, signal] = await within(exited, 10000, 'exit')
    return {
      running_after_repeat: running,
      answered: /\r\n\r\nHTTP\/1\.1 [2-5]\d\d /.test(answer),
      exit: (code ?? signal) as number | string,
    }
  } finally {
    caller?.destroy()
    child.kill('SIGKILL')
    rmSync(home, { recursive: true, force: true })
  }
}

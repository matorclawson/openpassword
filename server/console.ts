// Serves the built console. Unlike `next start`, it can take a listening socket the service manager holds, and it
// bounds its own shutdown.
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import next from 'next'
import { consoleServer } from './console-server.ts'
import { heldSocket, listenServer } from './listen.ts'

const port = Number(process.env.OPENPASSWORD_WEB_PORT || 3000)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid console port')
const held = heldSocket(process.env, process.pid)
for (const name of ['LISTEN_PID', 'LISTEN_FDS', 'LISTEN_FDNAMES']) delete process.env[name]
let serving: ReturnType<typeof consoleServer> | undefined
let stopping = false
const app = next({
  dev: false,
  dir: fileURLToPath(new URL('..', import.meta.url)),
  hostname: '127.0.0.1',
  port,
})
// Every signal waits for the same shutdown.
let ending: Promise<void> | undefined
const stop = () => (ending ??= end())
async function end() {
  stopping = true
  // Before it serves there is nothing to finish.
  if (!serving) process.exit(0)
  await serving.close()
  // Next may keep timers of its own, and must not keep the process.
  await Promise.race([app.close(), sleep(2000)])
  process.exit(0)
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void stop())
// Prepared before listening: until then a held socket keeps callers waiting, and none of them is refused.
await app.prepare()
if (!stopping) {
  const opened = consoleServer(app.getRequestHandler())
  await listenServer(opened.server, held, port)
  serving = opened
  console.log('OpenPassword console is listening.')
}

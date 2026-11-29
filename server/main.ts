import { fileURLToPath } from 'node:url'
import { service } from './service.ts'
import { heldSocket, listen } from './listen.ts'
import { startHeld } from './hold.ts'
import { resolve } from 'node:path'
import { homedir } from 'node:os'
import type { FastifyInstance } from 'fastify'
process.umask(0o077)
const dir = resolve(process.env.OPENPASSWORD_HOME || homedir() + '/.openpassword')
const held = heldSocket(process.env, process.pid)
// Engine processes inherit this environment and must not take the socket for theirs.
for (const name of ['LISTEN_PID', 'LISTEN_FDS', 'LISTEN_FDNAMES']) delete process.env[name]
let api: ReturnType<typeof service> | undefined
const stop = new AbortController()
// Registered before any waiting: an unhandled signal would end the process.
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    stop.abort()
    void api?.close()
  })
let serving: FastifyInstance | undefined
// A drain is for a serving broker: one that is still being proven ignores the signal.
process.on('SIGUSR2', () => serving?.getDecorator<() => void>('beginDrain')())
serving = await startHeld({
  holdFile: process.env.OPENPASSWORD_HOLD_FILE,
  proofFile: process.env.OPENPASSWORD_PROOF_FILE,
  stop: stop.signal,
  open: () =>
    (api = service(
      dir,
      process.env.OPENPASSWORD_WEB_ORIGIN || 'http://localhost:3000',
      undefined,
      undefined,
      true,
      { engineBin: fileURLToPath(new URL('../engine-bin/', import.meta.url)), held },
    )),
  accept: (opened) => listen(opened, held, Number(process.env.OPENPASSWORD_PORT || 4141)),
})
if (serving)
  console.log(
    'OpenPassword broker is listening. Use openpassword setup-code on the host or setup-code --ssh from your laptop for first-time setup.',
  )

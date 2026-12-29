import { fileURLToPath } from 'node:url'
import { service } from './service.ts'
import { heldSocket, listen } from './listen.ts'
import { releaseWhenAsked, startHeld } from './hold.ts'
import type { Release } from './release.ts'
import { resolve } from 'node:path'
import { homedir } from 'node:os'
import { personalPlace, stateDir } from '../packages/client/paths.ts'
import type { FastifyInstance } from 'fastify'
process.umask(0o077)
const dir = resolve(
  process.env.OPENPASSWORD_HOME || stateDir('openpassword', personalPlace('server', homedir())),
)
const held = heldSocket(process.env, process.pid)
const handoverDir = process.env.OPENPASSWORD_HANDOVER_DIR
const holdFile = process.env.OPENPASSWORD_HOLD_FILE
const proofFile = process.env.OPENPASSWORD_PROOF_FILE
// Engine processes inherit this environment and must not take the socket for theirs.
for (const name of ['LISTEN_PID', 'LISTEN_FDS', 'LISTEN_FDNAMES']) delete process.env[name]
let api: ReturnType<typeof service> | undefined
const stop = new AbortController()
// Registered before any waiting: an unhandled signal would end the process.
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => {
    // The handlers stay: without one, a second delivery of the same signal would end the process while it is closing.
    if (stop.signal.aborted) return
    stop.abort()
    void api?.close()
  })
let serving: FastifyInstance | undefined
// A drain is for a serving broker: one that is still being proven ignores the signal.
process.on('SIGUSR2', () => serving?.getDecorator<() => void>('beginDrain')())
serving = await startHeld({
  holdFile,
  proofFile,
  stop: stop.signal,
  open: () =>
    (api = service(
      dir,
      process.env.OPENPASSWORD_WEB_ORIGIN || 'http://localhost:3000',
      undefined,
      undefined,
      true,
      {
        engineBin: fileURLToPath(new URL('../engine-bin/', import.meta.url)),
        held,
        handover: handoverDir ? { dir: resolve(handoverDir) } : undefined,
      },
    )),
  accept: (opened) => listen(opened, held, Number(process.env.OPENPASSWORD_PORT || 4141)),
})
if (serving) {
  serving.getDecorator<() => void>('serveHandover')()
  console.log(
    'OpenPassword broker is listening. Use openpassword setup-code on the host or setup-code --ssh from your laptop for first-time setup.',
  )
  const release = serving.getDecorator<Release>('release')
  if (holdFile && (await releaseWhenAsked({ holdFile, proofFile, release, stop: stop.signal }))) {
    await serving.close()
    console.log('OpenPassword broker stopped after a release request.')
  }
}

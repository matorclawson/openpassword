// A broker on a handed socket, without engines: what server/main.ts does with LISTEN_FDS.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { service } from '../../server/service.ts'
import { heldSocket, listen, ListenError } from '../../server/listen.ts'
import { startHeld } from '../../server/hold.ts'

const [dir, port] = process.argv.slice(2)
const held = heldSocket(process.env, process.pid)
const holdFile = process.env.OPENPASSWORD_HOLD_FILE
const stop = new AbortController()
let api: ReturnType<typeof service> | undefined
process.once('SIGTERM', () => {
  stop.abort()
  void api?.close()
})
// Held, the first line says that the broker has started; otherwise it says that it is serving.
if (holdFile) console.log('starting')
try {
  const serving = await startHeld({
    holdFile,
    proofFile: process.env.OPENPASSWORD_PROOF_FILE,
    stop: stop.signal,
    open: () => {
      api = service(dir, undefined, fetch, false, false, { held })
      // Tells the test that a waiting read has reached its handler. The handler registers it before any further input.
      api.addHook('preHandler', async (r) => {
        if (r.url.includes('wait=20000')) writeFileSync(join(dir, 'waiting'), '')
      })
      return api
    },
    accept: (opened) => listen(opened, held, Number(port)),
  })
  if (!holdFile) console.log('ready')
  // Marks a broker that let go of the vault by itself.
  else if (!serving && !stop.signal.aborted) writeFileSync(join(dir, 'left'), '')
} catch (error) {
  if (!(error instanceof ListenError)) throw error
  console.log(error.code)
}

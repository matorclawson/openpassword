// A broker on a handed socket, without engines: what server/main.ts does with LISTEN_FDS.
import { service } from '../../server/service.ts'
import { heldSocket, listen, ListenError } from '../../server/listen.ts'

const [dir, port] = process.argv.slice(2)
const held = heldSocket(process.env, process.pid)
const api = service(dir, undefined, fetch, false, false, { held })
try {
  await listen(api, held, Number(port))
  process.once('SIGTERM', () => void api.close())
  console.log('ready')
} catch (error) {
  await api.close()
  if (!(error instanceof ListenError)) throw error
  console.log(error.code)
}

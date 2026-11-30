// A console server on a handed socket, with a handler of its own in place of the built console.
import { consoleServer } from '../../server/console-server.ts'
import { heldSocket, listenServer, ListenError } from '../../server/listen.ts'

const port = Number(process.argv[2])
const held = heldSocket(process.env, process.pid)
const { server, close } = consoleServer(async (_request, response) => response.end(String(process.pid)))
process.once('SIGTERM', () => void close().then(() => process.exit(0)))
try {
  await listenServer(server, held, port)
  console.log('ready')
} catch (error) {
  if (!(error instanceof ListenError)) throw error
  console.log(error.code)
  await close()
}

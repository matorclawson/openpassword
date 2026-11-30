// A console server that stops on signals as the console does. `/stream` ends when a line arrives on standard input.
import type { ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { consoleServer, stopOnSignals } from '../../server/console-server.ts'
import { listenServer } from '../../server/listen.ts'

const streams: ServerResponse[] = []
const { server, close } = consoleServer(async (request, response) => {
  if (request.url !== '/stream') return response.end('short')
  response.write('first;')
  streams.push(response)
})
process.stdin.once('data', () => {
  for (const stream of streams) stream.end('second')
})
stopOnSignals(async () => {
  await close()
  process.exit(0)
})
await listenServer(server, false, 0)
console.log((server.address() as AddressInfo).port)

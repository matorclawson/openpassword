// The console's own HTTP server. When it closes, a call that is already open, such as a model stream, may finish.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { heldServer } from './held-close.ts'

// Longer than the broker allows its own open calls, so that the broker's last word reaches the caller.
export const drainMs = 65000
export function consoleServer(
  handle: (request: IncomingMessage, response: ServerResponse) => Promise<unknown>,
  limits: { drainMs?: number; intakeMs?: number } = {},
) {
  const server = createServer()
  const held = heldServer(server, limits.intakeMs)
  server.on('request', (request, response) => {
    const writeHead = response.writeHead
    // Set as the headers leave: a proxied answer brings its own Connection header, and closing may begin after it.
    response.writeHead = function (this: ServerResponse, ...args: unknown[]) {
      if (held.last(request)) this.setHeader('connection', 'close')
      return Reflect.apply(writeHead, this, args)
    } as ServerResponse['writeHead']
    handle(request, response).catch((error: unknown) => {
      console.error('The console failed to answer a request:', error)
      if (response.headersSent) return void response.destroy()
      response.statusCode = 500
      response.end('Internal Server Error')
    })
  })
  let closed: Promise<void> | undefined
  // Stops accepting at once. Resolves when every open call has ended, or has been cut at the deadline.
  const close = () =>
    (closed ??= new Promise<void>((done) => {
      held.begin()
      const cut = setTimeout(() => server.closeAllConnections(), limits.drainMs ?? drainMs)
      server.close(() => {
        clearTimeout(cut)
        done()
      })
    }))
  return { server, close }
}

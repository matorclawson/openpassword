// The console's own HTTP server. When it closes, a call that is already open, such as a model stream, may finish.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { heldServer } from './held-close.ts'

// Longer than the broker allows its own open calls, so that the broker's last word reaches the caller.
export const drainMs = 65000
// Every delivery of a stop signal waits for one shutdown. The handlers stay: without one, a second delivery of the same
// signal would end the process while calls are still open.
export function stopOnSignals(end: () => Promise<void>) {
  let ending: Promise<void> | undefined
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void (ending ??= end()))
}
// A header list or object, as `writeHead` takes them, without its Connection header. A list of pairs comes back flat,
// the only list `writeHead` takes once a header has been set. Other arguments pass unchanged.
function withoutConnection(value: unknown) {
  const other = (name: unknown) => String(name).toLowerCase() !== 'connection'
  if (Array.isArray(value))
    return Array.isArray(value[0])
      ? value.filter(([name]) => other(name)).flatMap(([name, content]) => [name, content])
      : value.filter((_, i) => other(value[i - (i % 2)]))
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).filter(([name]) => other(name)))
}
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
      if (!held.last(request)) return Reflect.apply(writeHead, this, args)
      this.setHeader('connection', 'close')
      // Headers handed to this call would replace the one just set.
      return Reflect.apply(writeHead, this, args.map(withoutConnection))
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

// With a held socket the broker closes while callers are still arriving. It has to end soon, answering what it can.
import type { FastifyInstance } from 'fastify'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'

export function heldServer(server: Server, intakeMs = 5000) {
  // Each open connection, with the requests it has been admitted with and not yet been fully answered.
  const owed = new Map<Socket, Set<IncomingMessage>>()
  const retiring = new WeakSet<Socket>()
  // Bytes read when a connection was last owed nothing: unchanged means it is idle between requests.
  const idleAt = new WeakMap<Socket, number>()
  let closing = false
  let late = false
  // A request that has arrived whole is answered however long that takes. Anything else has until the deadline.
  const awaited = (pending: Set<IncomingMessage>) => [...pending].some((request) => request.complete)
  // Ends our side first, so that what is queued is delivered rather than discarded by a reset.
  function retire(socket: Socket) {
    retiring.add(socket)
    socket.end(() => socket.destroy())
  }
  // Only ever acts on the one connection: another's answer may still be on its way out.
  function settle(socket: Socket) {
    const pending = owed.get(socket)
    if (!closing || !pending) return
    if (!pending.size) retire(socket)
    else if (late && !awaited(pending)) socket.destroy()
  }
  server.on('connection', (socket: Socket) => {
    owed.set(socket, new Set())
    socket.once('close', () => owed.delete(socket))
  })
  server.prependListener('request', (request: IncomingMessage, response: ServerResponse) => {
    owed.get(request.socket)?.add(request)
    response.once('finish', () => {
      const pending = owed.get(request.socket)
      pending?.delete(request)
      if (pending && !pending.size) idleAt.set(request.socket, request.socket.bytesRead)
      settle(request.socket)
    })
  })
  // Node's own sweep, which Server.close runs, can destroy a connection that still has a later answer to deliver. This
  // one closes only a connection that is owed nothing and has sent nothing since.
  server.closeIdleConnections = () => {
    for (const [socket, pending] of owed)
      if (!pending.size && idleAt.get(socket) === socket.bytesRead) retire(socket)
  }
  // From the first call on, a connection is owed what it has asked for and no more.
  function begin() {
    if (closing) return
    closing = true
    // Node drops its header and request timers when a server closes: a request that never arrives in full would
    // otherwise hold the close until its peer leaves.
    setTimeout(() => {
      late = true
      for (const [socket, pending] of owed) if (!retiring.has(socket) && !awaited(pending)) socket.destroy()
    }, intakeMs).unref()
  }
  // Whether an answer on this request's connection, given now, is the last one it will get.
  const last = (request: IncomingMessage) => closing && (owed.get(request.socket)?.size ?? 0) <= 1
  return { begin, last }
}
export function heldClose(api: FastifyInstance, intakeMs?: number) {
  const { begin, last } = heldServer(api.server, intakeMs)
  api.addHook('preClose', async () => begin())
  // The last answer a connection is owed says that it is the last. An earlier one must not: that would drop the rest.
  api.addHook('onSend', async (request, reply, payload) => {
    if (last(request.raw)) reply.header('connection', 'close')
    return payload
  })
  return { begin }
}

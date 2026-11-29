// With a held socket the broker closes while callers are still arriving. It has to end soon, answering what it can.
import type { FastifyInstance } from 'fastify'
import type { Socket } from 'node:net'

export function heldClose(api: FastifyInstance, silenceMs = 5000) {
  const silent = new Set<Socket>()
  let closing = false
  api.server.on('connection', (socket: Socket) => {
    silent.add(socket)
    socket.once('close', () => silent.delete(socket))
  })
  api.server.on('request', (request) => silent.delete(request.socket))
  api.addHook('preClose', async () => {
    closing = true
    // Node drops its header and request timers when a server closes: a connection that never sends a request would
    // otherwise hold the close until its peer leaves.
    setTimeout(() => {
      for (const socket of silent) socket.destroy()
    }, silenceMs).unref()
  })
  // A kept-alive connection would hold the close until it timed out. An answer not yet started says it is the last;
  // one already under way has its connection closed once it ends.
  api.addHook('onSend', async (_request, reply, payload) => {
    if (closing) reply.header('connection', 'close')
    return payload
  })
  api.addHook('onResponse', async () => {
    if (closing) setImmediate(() => api.server.closeIdleConnections())
  })
}

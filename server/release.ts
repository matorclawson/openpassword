// The released broker's side of a handover: stop accepting, finish what writes the vault, give the vault up, then
// finish the model calls in progress within a deadline.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { setTimeout as sleep } from 'node:timers/promises'
import { HandoverError } from './handover.ts'

export type Call = { cut: () => void }
export type Released = { running: number; finished: Promise<void> }
export type Release = () => Promise<Released>
// A release that failed after the broker stopped accepting cannot be undone. The failure carries `stranded`, which
// resolves when what the broker had admitted is over, so that the broker can then stop.
export type Stranded = Error & { stranded?: Promise<void> }
// Longer than any provider call is allowed to take.
const strandedMs = 130000
export type HandoverOptions = { dir: string; streamMs?: number; settleMs?: number }

// Closed set. Only the first may be retried without asking anyone: nothing was sent to the provider.
const answers = {
  broker_updating: [503, 'The broker is updating. Send the request again'],
  broker_update_interrupted: [
    502,
    'The broker was updated before this reply finished. It may have been billed. Check before sending it again',
  ],
} as const
export function refuseUpdating(reply: FastifyReply, code: keyof typeof answers) {
  if (code === 'broker_updating') reply.header('Retry-After', '1')
  return reply
    .code(answers[code][0])
    .header('OpenPassword-Protocol-Version', '1')
    .send({ code, detail: answers[code][1], public: true })
}
// The event that ends a stream cut by an update. The blank line first ends whatever event was only partly sent.
export const interrupted =
  '\n\ndata: ' +
  JSON.stringify({
    error: { code: 'broker_update_interrupted', message: answers.broker_update_interrupted[1] },
  }) +
  '\n\n'

// Must be created before any route, so that every handler is counted.
export function releasing(api: FastifyInstance) {
  // Requests whose connection is open, and handlers still running: a caller who has left does not stop a handler.
  const open = new Set<FastifyRequest>()
  const handling = new Set<FastifyRequest>()
  // Model calls that have been sent to their provider: they write nothing more until they finish.
  const sent = new WeakSet<FastifyRequest>()
  const calls = new Map<string, Call>()
  let phase: 'serving' | 'releasing' | 'released' = 'serving'
  api.addHook('onRoute', (route) => {
    const handler = route.handler
    route.handler = function (request, reply) {
      const result = handler.call(this, request, reply)
      const then = (result as unknown as PromiseLike<unknown> | undefined)?.then
      if (then) {
        handling.add(request)
        const done = () => void handling.delete(request)
        then.call(result as unknown as PromiseLike<unknown>, done, done)
      }
      return result
    }
  })
  const busy = () => [...open, ...handling].some((request) => !sent.has(request))
  function cutAll() {
    for (const [id, call] of calls)
      try {
        call.cut()
      } catch (error) {
        console.warn('A result could not be left for the next broker (' + id + '): ' + (error as Error).message)
      }
  }
  return {
    calls,
    sent,
    phase: () => phase,
    cutAll,
    track(request: FastifyRequest, reply: FastifyReply) {
      open.add(request)
      const left = () => void open.delete(request)
      reply.raw.once('finish', left)
      reply.raw.once('close', left)
    },
    async release(options: {
      // Whether an earlier handover still has calls to record.
      earlier: () => boolean
      streamMs: number
      settleMs: number
      // Answers waiting readers and stops owing idle connections anything.
      stopAccepting: () => void
      // Ends the writers that are not requests.
      endWriters: () => Promise<void>
      // Without yielding: leaves the database complete, lists the unfinished calls and makes the database read-only.
      lock: (list: { pid: number; deadline: number; executions: string[] }) => void
    }): Promise<Released> {
      if (phase !== 'serving') throw new HandoverError('handover_repeated')
      if (options.earlier()) throw new HandoverError('handover_in_progress')
      phase = 'releasing'
      let closed = false
      let deadline = 0
      try {
        options.stopAccepting()
        closed = !api.server.listening
        if (!closed) api.server.close(() => (closed = true))
        const settle = Date.now() + options.settleMs
        while (busy()) {
          if (Date.now() >= settle) throw new HandoverError('handover_timeout')
          await sleep(10)
        }
        await options.endWriters()
        // No await from here until the broker is released: a call finishes either into the vault or into a file.
        deadline = Date.now() + options.streamMs
        options.lock({ pid: process.pid, deadline, executions: [...calls.keys()] })
      } catch (error) {
        const until = Date.now() + strandedMs
        const stranded = (async () => {
          while ((busy() || calls.size) && Date.now() < until) await sleep(20)
        })()
        throw Object.assign(error as Error, { stranded })
      }
      phase = 'released'
      const running = calls.size
      const finished = (async () => {
        let cut = false
        while (calls.size || !closed) {
          if (!cut && Date.now() >= deadline) {
            cut = true
            cutAll()
          }
          // A reader that does not take its last bytes is not waited for any longer.
          if (Date.now() >= deadline + 2000) break
          await sleep(20)
        }
        api.server.closeAllConnections()
      })()
      return { running, finished }
    },
  }
}

// Only synchronous work may run inside the single broker writer. Proof claims
// survive business refusals. No caller gets permission to send before COMMIT.
import { AsyncResource } from 'node:async_hooks'
import type { DatabaseSync } from 'node:sqlite'
import { ZodError } from 'zod'
import { Refusal } from './refusal.ts'

type Job = { run: () => () => void; reject: (error: unknown) => void }
export function admissionWriter(db: DatabaseSync, limit = 8, capacity = 16) {
  const pending: Job[] = []
  function drain() {
    const batch = pending.splice(0, limit)
    if (pending.length) setImmediate(drain)
    try {
      db.exec('BEGIN IMMEDIATE')
      const finish = batch.map((job) => job.run())
      db.exec('COMMIT')
      for (const deliver of finish) deliver()
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      for (const job of batch) job.reject(error)
    }
  }
  return function enqueue<G, T>(authorize: () => G, reserve: (grant: G) => T): Promise<T> {
    if (pending.length >= capacity) return Promise.reject(new Refusal(503, 'Admission queue full'))
    return new Promise<T>((resolve, reject) => {
      const run = AsyncResource.bind(() => {
        let debit = false
        try {
          const grant = authorize()
          db.exec('SAVEPOINT debit')
          debit = true
          const value = reserve(grant)
          if (value instanceof Promise) throw Error('Asynchronous admission')
          db.exec('RELEASE debit')
          return () => resolve(value)
        } catch (error) {
          if (!(error instanceof Refusal || error instanceof ZodError)) throw error
          if (debit) db.exec('ROLLBACK TO debit; RELEASE debit')
          return () => reject(error)
        }
      })
      pending.push({ run, reject })
      if (pending.length === 1) setImmediate(drain)
    })
  }
}

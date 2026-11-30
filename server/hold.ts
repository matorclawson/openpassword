// An updater holds the broker with a stage written into a file. A held socket starts the broker whenever a caller is
// waiting, so the broker itself, however it was started, waits here before it touches the vault.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import type { FastifyInstance } from 'fastify'
import releasePackage from '../package.json' with { type: 'json' }
import type { Release, Stranded } from './release.ts'

// `wait`: leave the vault alone. `prove`: open it and report health for that attempt, but accept nobody. `open`: serve.
export type Stage = { stage: 'wait' } | { stage: 'open' } | { stage: 'prove'; attempt: string }
// Only an absent file opens; anything that is not understood keeps holding.
export function stageOf(text: string | null): Stage {
  if (text === null) return { stage: 'open' }
  const attempt = /^prove ([A-Za-z0-9-]{1,64})$/.exec(text.trim())?.[1]
  return attempt ? { stage: 'prove', attempt } : { stage: 'wait' }
}
export function readStage(file: string): Stage {
  try {
    return stageOf(readFileSync(file, 'utf8'))
  } catch (error) {
    return stageOf((error as NodeJS.ErrnoException).code === 'ENOENT' ? null : '')
  }
}
const pause = (stop: AbortSignal) => sleep(20, undefined, { signal: stop }).catch(() => {})
// A serving broker is asked to release through the same file. A broker that starts and reads this waits.
export const releaseOf = (text: string) => /^release ([A-Za-z0-9-]{1,64})$/.exec(text.trim())?.[1]
// The updater reads this. It names the attempt and the process, so that no other report can stand for them.
function writeReport(file: string, attempt: string, result: object) {
  const temporary = file + '.writing'
  const proof = { ...result, attempt, version: releasePackage.version, pid: process.pid }
  writeFileSync(temporary, JSON.stringify(proof))
  renameSync(temporary, file)
}
// True once healthy. False if the attempt is no longer wanted, or the process was told to stop.
async function healthy(api: FastifyInstance, within: number, wanted: () => boolean) {
  let expired = false
  const timer = setTimeout(() => (expired = true), within)
  try {
    while (wanted()) {
      // A health check that never answers must not outlast the deadline.
      let answer: { status?: string } | undefined
      void api
        .inject('/health')
        .then((response) => response.json())
        .then(
          (body: { status?: string } | null) => (answer = body ?? {}),
          () => (answer = {}),
        )
      while (!answer && !expired && wanted()) await sleep(10)
      if (answer?.status === 'ok') return true
      if (expired) throw Error('The broker did not become healthy')
      await sleep(50)
    }
    return false
  } finally {
    clearTimeout(timer)
  }
}
// Resolves with the serving broker, or with nothing once it has let go of the vault: told to stop, or told to wait after
// it had opened it. An updater that writes `wait` must still see the process gone before it touches the vault.
export async function startHeld<T extends FastifyInstance>(options: {
  holdFile?: string
  proofFile?: string
  open: () => T
  accept: (api: T) => Promise<void>
  stop: AbortSignal
  healthyMs?: number
}): Promise<T | undefined> {
  const { holdFile, proofFile, stop } = options
  const stage = (): Stage => (holdFile ? readStage(holdFile) : { stage: 'open' })
  const withdraw = () => {
    if (proofFile) rmSync(proofFile, { force: true })
  }
  const report = (attempt: string, result: { status: 'ok' | 'failed'; detail?: string }) => {
    if (proofFile) writeReport(proofFile, attempt, result)
  }
  withdraw()
  let api: T | undefined
  let proven: string | undefined
  let proving: string | undefined
  try {
    while (!stop.aborted) {
      const now = stage()
      if (now.stage === 'open') {
        withdraw()
        proving = undefined
        api ??= options.open()
        await options.accept(api)
        return api
      }
      if (now.stage === 'wait') {
        withdraw()
        proving = undefined
        // Once opened, the only way to leave the vault alone is to close and go.
        if (api) break
      } else if (proven !== now.attempt) {
        withdraw()
        proving = now.attempt
        api ??= options.open()
        const wanted = () => {
          const current = stage()
          return !stop.aborted && current.stage === 'prove' && current.attempt === now.attempt
        }
        if ((await healthy(api, options.healthyMs ?? 20000, wanted)) && wanted()) {
          report(now.attempt, { status: 'ok' })
          proven = now.attempt
        }
        continue
      }
      await pause(stop)
    }
    withdraw()
    await api?.close()
  } catch (error) {
    // Neither the report nor the close may replace the reason.
    try {
      const current = stage()
      // Only an attempt that is still asked for gets a failure written for it.
      if (!stop.aborted && current.stage === 'prove' && current.attempt === proving)
        report(current.attempt, { status: 'failed', detail: (error as Error).message })
    } catch {}
    try {
      await api?.close()
    } catch {}
    throw error
  }
}
// Watches a serving broker's hold file. Resolves true once the broker has nothing left to do and must be closed: it
// released and its last call is over, or it failed after it stopped accepting. Resolves false if it is told to stop
// first. An attempt refused before anything changed is reported, and a later one is still heard.
export async function releaseWhenAsked(options: {
  holdFile: string
  proofFile?: string
  release: Release
  stop: AbortSignal
}): Promise<boolean> {
  const report = (attempt: string, result: object) => {
    // A report that cannot be written changes nothing: the updater stops a broker that does not report.
    try {
      if (options.proofFile) writeReport(options.proofFile, attempt, result)
    } catch (error) {
      console.warn('The release report was not written: ' + (error as Error).message)
    }
  }
  let refused: string | undefined
  while (!options.stop.aborted) {
    let text = ''
    try {
      text = readFileSync(options.holdFile, 'utf8')
    } catch {}
    const attempt = releaseOf(text)
    if (attempt && attempt !== refused)
      try {
        const released = await options.release()
        report(attempt, { status: 'released', running: released.running })
        await released.finished
        return true
      } catch (error) {
        refused = attempt
        const { code, message, stranded } = error as Stranded & { code?: string }
        report(attempt, { status: 'refused', code, detail: message })
        if (stranded) {
          await stranded
          return true
        }
      }
    await pause(options.stop)
  }
  return false
}

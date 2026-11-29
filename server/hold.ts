// An updater holds the broker with a stage written into a file. A held socket starts the broker whenever a caller is
// waiting, so the broker itself, however it was started, waits here before it touches the vault.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import type { FastifyInstance } from 'fastify'
import releasePackage from '../package.json' with { type: 'json' }

// `wait`: leave the vault alone. `prove`: open it and report health, but accept nobody. `open`: serve.
export type Stage = 'wait' | 'prove' | 'open'
// Only an absent file opens; anything that is not understood keeps holding.
export function stageOf(text: string | null): Stage {
  if (text === null) return 'open'
  return text.trim() === 'prove' ? 'prove' : 'wait'
}
export function readStage(file: string): Stage {
  try {
    return stageOf(readFileSync(file, 'utf8'))
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'open' : 'wait'
  }
}
// Null once the process has been told to stop.
async function reached(file: string, wanted: (stage: Stage) => boolean, stop: AbortSignal) {
  while (!stop.aborted) {
    const stage = readStage(file)
    if (wanted(stage)) return stage
    await sleep(20, undefined, { signal: stop }).catch(() => {})
  }
  return null
}
async function healthy(api: FastifyInstance, within: number, stop: AbortSignal) {
  const end = Date.now() + within
  while (!stop.aborted) {
    if ((await api.inject('/health')).json().status === 'ok') return
    if (Date.now() > end) throw Error('The broker did not become healthy')
    await sleep(50)
  }
}
export async function startHeld<T extends FastifyInstance>(options: {
  holdFile?: string
  proofFile?: string
  open: () => T
  accept: (api: T) => Promise<void>
  stop: AbortSignal
  healthyMs?: number
}): Promise<T | undefined> {
  const { holdFile, proofFile, stop } = options
  // The updater reads this. It names the process, so that an earlier broker's report cannot stand for this one.
  const report = (result: { status: 'ok' | 'failed'; detail?: string }) => {
    if (!proofFile) return
    const temporary = proofFile + '.writing'
    writeFileSync(temporary, JSON.stringify({ ...result, version: releasePackage.version, pid: process.pid }))
    renameSync(temporary, proofFile)
  }
  if (proofFile) rmSync(proofFile, { force: true })
  if (holdFile && !(await reached(holdFile, (stage) => stage !== 'wait', stop))) return
  let api: T | undefined
  try {
    api = options.open()
    if (holdFile && readStage(holdFile) !== 'open') {
      await healthy(api, options.healthyMs ?? 20000, stop)
      if (!stop.aborted) report({ status: 'ok' })
      await reached(holdFile, (stage) => stage === 'open', stop)
    }
    if (stop.aborted) {
      await api.close()
      return
    }
    await options.accept(api)
    return api
  } catch (error) {
    report({ status: 'failed', detail: (error as Error).message })
    await api?.close()
    throw error
  }
}

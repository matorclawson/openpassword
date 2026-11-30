// One broker hands the vault to the next. The released broker writes the vault no more: the model calls it is still
// finishing are listed in a directory beside the vault, and each one's result is left there as a file. The broker that
// serves records every result once. The directory holds execution ids, outcomes and usage numbers, never a secret.
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, relative, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'

const refusals = {
  handover_unconfigured: 'A handover needs a held socket and OPENPASSWORD_HANDOVER_DIR',
  handover_directory_unsafe: 'The handover directory must be a private directory outside the vault directory',
  handover_repeated: 'This broker has already been asked to release',
  handover_in_progress: 'An earlier handover still has calls to record',
  handover_timeout: 'Requests in progress did not finish in time to release',
  handover_store_busy: 'The vault database could not be settled for a copy',
} as const
export class HandoverError extends Error {
  readonly code: keyof typeof refusals
  constructor(code: keyof typeof refusals, detail?: string) {
    super(code + ': ' + (detail ?? refusals[code]))
    this.code = code
  }
}
// How long past a released broker's own deadline its results are still waited for.
export const graceMs = 10000

const execution = z.string().regex(/^exec_[0-9a-f-]{36}$/)
const settlement = z
  .object({
    execution,
    outcome: z.enum(['confirmed', 'ambiguous']),
    status: z.number().int().min(100).max(599).nullable(),
    usage: z.unknown(),
  })
  .strict()
export type Settlement = z.infer<typeof settlement>
const releaseList = z
  .object({
    pid: z.number().int().positive(),
    deadline: z.number().int().positive(),
    executions: z.array(execution),
  })
  .strict()
export type ReleaseList = z.infer<typeof releaseList>

// A provider's usage report with everything but its numbers removed. Anything else stays present as null, so that a
// tariff reads the same price, or the same lack of one, as it would from the original.
export function usageNumbers(value: unknown, depth = 0): unknown {
  if (value === undefined) return undefined
  if (typeof value === 'number') return value
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 4) return null
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => /^[A-Za-z_][A-Za-z_0-9]{0,63}$/.test(key))
      .map(([key, inner]) => [key, usageNumbers(inner, depth + 1)]),
  )
}
function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}
const settled = /^(exec_[0-9a-f-]{36})\.settle\.json$/
const listed = /^release-[0-9a-f-]{36}\.json$/

export function handover(directory: string, vault: string) {
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const info = lstatSync(directory)
    const from = relative(realpathSync(vault), realpathSync(directory))
    if (
      !info.isDirectory() ||
      (info.mode & 0o077) !== 0 ||
      (process.getuid && info.uid !== process.getuid()) ||
      !(from === '..' || from.startsWith('..' + sep))
    )
      throw Error()
  } catch {
    throw new HandoverError('handover_directory_unsafe')
  }
  function sync() {
    const fd = openSync(directory, constants.O_RDONLY)
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }
  // Appears whole or not at all, and is on disk when this returns.
  function put(name: string, value: unknown) {
    const temporary = join(directory, '.' + randomUUID())
    try {
      writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx', flush: true })
      renameSync(temporary, join(directory, name))
      sync()
    } finally {
      rmSync(temporary, { force: true })
    }
  }
  // A file that cannot be understood is set aside, so that its call is held like any other without a result.
  function read<T>(name: string, shape: z.ZodType<T>): T | undefined {
    const file = join(directory, name)
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    try {
      return shape.parse(JSON.parse(text))
    } catch {
      console.warn('A handover file could not be read and was set aside: ' + name)
      renameSync(file, file + '.refused')
      return undefined
    }
  }
  function result(id: string) {
    const found = read(id + '.settle.json', settlement)
    return found?.execution === id ? found : undefined
  }
  const lists = () =>
    readdirSync(directory)
      .filter((name) => listed.test(name))
      .flatMap((name) => {
        const list = read(name, releaseList)
        return list ? [{ name, list }] : []
      })
  const results = () => readdirSync(directory).flatMap((name) => settled.exec(name)?.[1] ?? [])
  const gone = (list: ReleaseList) => !alive(list.pid) || Date.now() > list.deadline + graceMs

  return {
    announce(list: ReleaseList) {
      put('release-' + randomUUID() + '.json', releaseList.parse(list))
    },
    settle(value: Settlement) {
      put(value.execution + '.settle.json', settlement.parse({ ...value, usage: usageNumbers(value.usage) ?? null }))
    },
    // Calls a starting broker must leave as they are: their result is here, or their broker may still deliver it.
    expected() {
      return new Set([...results(), ...lists().flatMap(({ list }) => (gone(list) ? [] : list.executions))])
    },
    unfinished: () => lists().length > 0,
    // `open`: the call is still unrecorded. `record` must do nothing for a call that is not.
    apply(open: (id: string) => boolean, record: (value: Settlement) => void) {
      function take(value: Settlement) {
        record(value)
        rmSync(join(directory, value.execution + '.settle.json'), { force: true })
      }
      for (const { name, list } of lists()) {
        // Decided before the results are read: whatever a broker that is gone wrote is then there to read.
        const dead = gone(list)
        let waiting = 0
        for (const id of list.executions) {
          const found = result(id)
          if (found) take(found)
          else if (!open(id)) continue
          else if (dead) record({ execution: id, outcome: 'ambiguous', status: null, usage: null })
          else waiting++
        }
        if (!waiting) rmSync(join(directory, name), { force: true })
      }
      for (const id of results()) {
        const found = result(id)
        if (found) take(found)
      }
    },
  }
}

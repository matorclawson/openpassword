// The files by which an updater runs two instances of the broker and the console side by side: their names, the stage
// each broker is held in, what a broker reports back, and which instance a held socket starts. Nothing here calls
// systemd, and the updater does not use any of it yet.
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

export type Service = 'broker' | 'web'
// An instance is a release version and a number, so that a release can be installed again beside itself.
const name = /^(\d+\.\d+\.\d+)-([1-9]\d{0,8})$/
const unitName = /^openpassword-(?:broker|web)-(.+)\.service$/
const attemptName = /^[A-Za-z0-9-]{1,64}$/

// Closed set.
type Refusal = 'instance_name_invalid' | 'attempt_invalid' | 'report_path_untrusted'
function refusal(code: Refusal, message: string) {
  return Object.assign(Error(message), { code })
}
function checked(instance: string) {
  if (!name.test(instance)) throw refusal('instance_name_invalid', 'Invalid instance name')
  return instance
}
export const unitOf = (service: Service, instance: string) =>
  'openpassword-' + service + '-' + checked(instance) + '.service'
// The next name for a release, numbered after every instance that any of these unit files names. Nothing is stored
// here: a number stays unused only if one updater at a time allocates, lists the unit files while it holds that lock,
// writes the new instance's unit files before it lets go, and never removes those of the highest number.
export function nextInstance(version: string, unitFiles: string[]) {
  const used = unitFiles.map((file) => Number(name.exec(unitName.exec(file)?.[1] ?? '')?.[2] ?? 0))
  return checked(version + '-' + (Math.max(0, ...used) + 1))
}

function syncDir(dir: string) {
  const fd = openSync(dir, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}
// Whole or not at all, still there after a power cut, and with this mode whatever the umask: the broker reads these
// files as another user.
function publish(file: string, content: string) {
  const temporary = file + '.' + randomUUID()
  const fd = openSync(temporary, 'wx', 0o644)
  try {
    fchmodSync(fd, 0o644)
    writeFileSync(fd, content)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temporary, file)
  syncDir(dirname(file))
}

// What server/hold.ts understands. `open` is the absence of the file: the broker serves.
export type Hold = { stage: 'open' } | { stage: 'wait' } | { stage: 'prove' | 'release'; attempt: string }
export function writeHold(file: string, hold: Hold) {
  if (hold.stage === 'open') {
    rmSync(file, { force: true })
    return syncDir(dirname(file))
  }
  if (hold.stage === 'wait') return publish(file, 'wait\n')
  if (!attemptName.test(hold.attempt)) throw refusal('attempt_invalid', 'Invalid attempt name')
  publish(file, hold.stage + ' ' + hold.attempt + '\n')
}

export type Expected = { attempt: string; pid: number; version: string }
export type Report = Expected &
  (
    | { status: 'ok' }
    | { status: 'failed'; detail?: string }
    | { status: 'released'; running: number }
    | { status: 'refused'; code?: string; detail?: string }
  )
const reportLimit = 65536
// Every directory from here to the root belongs to one of these users and nobody else can rename what is in it.
function trusted(from: string, owners: number[]) {
  for (let dir = from; ; dir = dirname(dir)) {
    const { uid, mode } = statSync(dir)
    // In a sticky directory only an entry's owner can rename it.
    if (!owners.includes(uid) || (mode & 0o022 && !(mode & 0o1000))) return false
    if (dir === dirname(dir)) return true
  }
}
// The report sits directly in the instance's runtime directory, which the broker owns. Everything above that directory,
// by the name given and where it leads, must be the owners' alone, or the broker or another user could choose which
// file is read. A directory that is not there yet holds no report.
function checkAncestry(file: string, owners: number[]) {
  let above: boolean
  try {
    above = [realpathSync(dirname(dirname(file))), dirname(realpathSync(dirname(file)))].every((dir) =>
      trusted(dir, owners),
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (!above) throw refusal('report_path_untrusted', 'The report is below a directory that others can change')
}
// At most one byte more than the limit is read, however the file grows while it is read.
function readBounded(fd: number) {
  const buffer = Buffer.alloc(reportLimit + 1)
  let length = 0
  while (length < buffer.length) {
    const read = readSync(fd, buffer, length, buffer.length - length, null)
    if (!read) break
    length += read
  }
  return length > reportLimit ? null : buffer.toString('utf8', 0, length)
}
const optionalText = (value: unknown): value is string | undefined => value === undefined || typeof value === 'string'
// Only the fields a status has, each of its type.
function reportOf(found: Record<string, unknown>, expected: Expected): Report | null {
  const { status, running, code, detail } = found
  if (status === 'ok') return { ...expected, status }
  if (status === 'released')
    return typeof running === 'number' && Number.isSafeInteger(running) && running >= 0
      ? { ...expected, status, running }
      : null
  if ((status !== 'failed' && status !== 'refused') || !optionalText(detail)) return null
  const why = detail === undefined ? {} : { detail }
  if (status === 'failed') return { ...expected, status, ...why }
  if (!optionalText(code)) return null
  return { ...expected, status, ...why, ...(code === undefined ? {} : { code }) }
}
// The broker writes this and the updater reads it as root: only a small ordinary file is read, never through a link.
// Nothing is returned unless it names this attempt, this process and this release. `owners` are the users trusted with
// the directories above the report.
export function readReport(file: string, expected: Expected, owners = [0]): Report | null {
  checkAncestry(file, owners)
  let fd: number | undefined
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    if (!fstatSync(fd).isFile()) return null
    const content = readBounded(fd)
    if (content === null) return null
    const found = JSON.parse(content) as Record<string, unknown> | null
    return found &&
      found.attempt === expected.attempt &&
      found.pid === expected.pid &&
      found.version === expected.version
      ? reportOf(found, expected)
      : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// Which instance a held socket starts. The directory is the socket unit's drop-in directory; the change takes effect
// when systemd reloads its configuration.
export function pointSocket(dropInDir: string, service: Service, instance: string) {
  publish(join(dropInDir, 'serving.conf'), '[Socket]\nService=' + unitOf(service, instance) + '\n')
}

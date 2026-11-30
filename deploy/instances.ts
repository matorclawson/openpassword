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
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

export type Service = 'broker' | 'web'
// An instance is a release version and a number that is never used twice, so that a release can be installed again.
const name = /^(\d+\.\d+\.\d+)-([1-9]\d{0,8})$/
const unitName = /^openpassword-(?:broker|web)-(.+)\.service$/
const attemptName = /^[A-Za-z0-9-]{1,64}$/

// Closed set.
function refusal(code: 'instance_name_invalid' | 'attempt_invalid', message: string) {
  return Object.assign(Error(message), { code })
}
function checked(instance: string) {
  if (!name.test(instance)) throw refusal('instance_name_invalid', 'Invalid instance name')
  return instance
}
export const unitOf = (service: Service, instance: string) =>
  'openpassword-' + service + '-' + checked(instance) + '.service'
// The next name for a release, numbered after every instance that any of these unit files names.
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

export type Report = {
  status: 'ok' | 'failed' | 'released' | 'refused'
  attempt: string
  version: string
  pid: number
  running?: number
  code?: string
  detail?: string
}
export type Expected = { attempt: string; pid: number; version: string }
const statuses = ['ok', 'failed', 'released', 'refused']
const reportLimit = 65536
// The broker writes this in a directory it owns and the updater reads it as root: only a small ordinary file is read,
// never through a link. Nothing is returned unless it names this attempt, this process and this release.
export function readReport(file: string, expected: Expected): Report | null {
  let fd: number | undefined
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const found = fstatSync(fd)
    if (!found.isFile() || found.size > reportLimit) return null
    const report = JSON.parse(readFileSync(fd, 'utf8')) as Report | null
    return report &&
      statuses.includes(report.status) &&
      report.attempt === expected.attempt &&
      report.pid === expected.pid &&
      report.version === expected.version
      ? report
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

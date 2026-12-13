// `openpassword ssh run|shell`: ask for a short-lived lease on a target host, wait for the owner to approve it, take
// the one certificate, and run the system ssh with a key pair made for this lease alone. The key, the certificate and
// their directory exist only while ssh runs; the lease is ended and the directory removed however the command stops.
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'

// What this command needs of the broker client: the OpenPassword class fits.
export type SshBroker = { request<T>(path: string, body?: unknown): Promise<T> }
export type SshOptions = {
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  log?: (line: string) => void
}
type View = {
  id: string
  state: string
  principal: string
  intent_sha256: string
  approve_by: string
  lease_end: string | null
  certificate?: string
}
type Issued = { certificate: string; principal: string; valid_before: string; lease_end: string }

const usage =
  'Usage: openpassword ssh run TARGET DESTINATION [--minutes N] [--login-minutes M] [--purpose TEXT] [-- COMMAND...]\n' +
  '       openpassword ssh shell TARGET DESTINATION [--minutes N] [--login-minutes M] [--purpose TEXT]\n' +
  '       openpassword ssh targets\n' +
  'TARGET is the target\u2019s name, such as deploy-profrod-site, or its id.'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const WAITING = ['requested', 'approved', 'creating']
const FINAL: Record<string, string> = {
  ssh_request_denied: 'The owner denied the request',
  ssh_request_expired: 'Nobody approved the request in time',
  ssh_lease_ended: 'The lease has ended',
  ssh_target_changed: 'The target changed since the request was made',
}
const ENDED: Record<string, string> = {
  denied: 'The owner denied the request',
  expired: 'Nobody approved the request in time',
  failed: 'The host could not make the user',
}
const refusal = (e: unknown) => e as { status?: number; code?: string }
// Worth asking again: the network, a busy or restarting broker.
const transient = (e: unknown) => {
  const { status } = refusal(e)
  return e instanceof TypeError || status === 429 || (!!status && status >= 500)
}

function parse(args: string[]) {
  const [mode, target, destination, ...rest] = args
  if ((mode !== 'run' && mode !== 'shell') || !target || !destination) throw Error(usage)
  if (target.trim() !== target || target.length > 100 || target.startsWith('-'))
    throw Error('TARGET is the target’s name or id; `openpassword ssh targets` lists them')
  // A host name or an ssh_config alias only: no user, no URI, nothing ssh would read as an option.
  if (!/^[A-Za-z0-9_.:\[\]%-]+$/.test(destination) || destination.startsWith('-'))
    throw Error('DESTINATION is a host name or ssh_config alias, without a user')
  let minutes = 60,
    login = 5,
    purpose = 'openpassword ssh run ' + destination,
    command: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i],
      value = rest[i + 1]
    if (flag === '--') {
      command = rest.slice(i + 1)
      break
    }
    if (value === undefined) throw Error(usage)
    if (flag === '--minutes') minutes = Number(value)
    else if (flag === '--login-minutes') login = Number(value)
    else if (flag === '--purpose') purpose = value
    else throw Error(usage)
    i++
  }
  if (!Number.isInteger(minutes) || minutes < 5)
    throw Error('--minutes is a whole number, at least 5')
  if (!Number.isInteger(login) || login < 1)
    throw Error('--login-minutes is a whole number, at least 1')
  if (!purpose.trim() || purpose.length > 200) throw Error('--purpose is 1 to 200 characters')
  if (mode === 'shell' && command.length) throw Error('ssh shell takes no command; use ssh run')
  return { mode, target, destination, minutes, login: Math.min(login, minutes), purpose, command }
}

// An unencrypted OpenSSH private key (openssh-key-v1) and its public key line, for a new Ed25519 pair.
export function ed25519Pair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url'),
    seed = Buffer.from(privateKey.export({ format: 'jwk' }).d!, 'base64url')
  const u32 = (n: number) => {
    const b = Buffer.alloc(4)
    b.writeUInt32BE(n)
    return b
  }
  const str = (b: Buffer | string) => {
    const bytes = Buffer.from(b)
    return Buffer.concat([u32(bytes.length), bytes])
  }
  const blob = Buffer.concat([str('ssh-ed25519'), str(pub)])
  const check = randomBytes(4)
  let secret = Buffer.concat([
    check,
    check,
    str('ssh-ed25519'),
    str(pub),
    str(Buffer.concat([seed, pub])),
    str(''),
  ])
  // Padding 1, 2, 3... up to the cipher block size, 8 for "none".
  const pad = (8 - (secret.length % 8)) % 8
  secret = Buffer.concat([secret, Buffer.from(Array.from({ length: pad }, (_, i) => i + 1))])
  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0'),
    str('none'),
    str('none'),
    str(''),
    u32(1),
    str(blob),
    str(secret),
  ]).toString('base64')
  const lines = body.match(/.{1,70}/g)!.join('\n')
  seed.fill(0)
  secret.fill(0)
  return {
    privateKey:
      '-----BEGIN OPENSSH PRIVATE KEY-----\n' + lines + '\n-----END OPENSSH PRIVATE KEY-----\n',
    publicKey: 'ssh-ed25519 ' + blob.toString('base64'),
  }
}

/**
 * Runs `openpassword ssh run|shell ...`. `args` is everything after `ssh`. Resolves to the exit code to use: ssh's own,
 * or 128 + the signal that stopped the command. Throws, after ending the lease and removing the files, on any other
 * failure; the caller prints the message and exits 1.
 */
export async function sshCommand(
  client: SshBroker,
  args: string[],
  options: SshOptions = {},
): Promise<number> {
  if (args[0] === 'targets') {
    if (args.length > 1) throw Error(usage)
    type Listed = { name: string; id: string; gate: boolean; lease_max: number }
    const { targets } = await client.request<{ targets: Listed[] }>('/v1/ssh/targets')
    for (const t of targets)
      console.log(
        [t.name, t.id, t.gate ? 'gate' : 'host', 'up to ' + Math.floor(t.lease_max / 60) + ' min'].join('\t'),
      )
    return 0
  }
  const o = parse(args)
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms))),
    now = options.now ?? Date.now,
    log = options.log ?? ((line: string) => console.error(line))

  // A signal goes to ssh first; while waiting it stops the wait. Either way the cleanup below runs.
  let child: ChildProcess | undefined,
    caught: NodeJS.Signals | undefined,
    wake = () => {}
  const stopped = new Promise<void>((ok) => (wake = ok))
  const onSignal = (signal: NodeJS.Signals) => {
    caught ??= signal
    if (child && child.exitCode === null && child.signalCode === null) child.kill(signal)
    wake()
  }
  const STOP = Symbol('stop')
  // A signal wins over whatever finished at the same time.
  const unlessStopped = <T>(p: Promise<T>) =>
    Promise.race([p, stopped]).then((v) => {
      if (caught) throw STOP
      return v as T
    })
  // Scratch goes under the host's ZEO_ROOT when it has one (tmp/), never elsewhere.
  const base = process.env.OPENPASSWORD_SSH_DIR || (process.env.ZEO_ROOT ? join(process.env.ZEO_ROOT, 'tmp') : tmpdir())
  const dir = mkdtempSync(join(base, 'openpassword-ssh-'))
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  let id: string | undefined
  try {
    chmodSync(dir, 0o700)
    const keyFile = join(dir, 'key'),
      certFile = join(dir, 'key-cert.pub')
    const pair = ed25519Pair()
    writeFileSync(keyFile, pair.privateKey, { mode: 0o600, flag: 'wx' })

    const body = {
      ...(UUID.test(o.target) ? { target_id: o.target } : { target: o.target }),
      public_key: pair.publicKey,
      purpose: o.purpose,
      lease_seconds: o.minutes * 60,
      login_seconds: o.login * 60,
      idempotency_key: randomBytes(24).toString('base64url'),
    }
    // The idempotency key makes a repeat after a lost answer the same request.
    let view: View | undefined
    for (let attempt = 1; !view; attempt++) {
      try {
        view = await unlessStopped(client.request<View>('/v1/ssh/requests', body))
      } catch (e) {
        if (e === STOP || attempt >= 3 || !transient(e)) throw e
        await unlessStopped(sleep(2000))
      }
    }
    id = view.id
    const principal = view.principal
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(principal))
      throw Error('Broker returned an unexpected principal')
    log('SSH request ' + id)
    log('principal ' + principal)
    log('intent ' + view.intent_sha256.slice(0, 12))
    log("waiting for the owner's approval")

    // Until approval is due, plus the host's two minutes to make the user and a margin.
    const deadline = Date.parse(view.approve_by) + 150_000
    let certificate: string | undefined
    while (!certificate) {
      if (view.state === 'ready') {
        try {
          certificate = (
            await unlessStopped(client.request<Issued>('/v1/ssh/requests/' + id + ':issue', {}))
          ).certificate
          break
        } catch (e) {
          const { code } = refusal(e)
          if (e === STOP) throw e
          if (code && FINAL[code]) throw Error(FINAL[code])
          if (code !== 'ssh_host_not_ready' && code !== 'ssh_request_not_approved' && !transient(e))
            throw e
        }
      } else if (view.state === 'issued' && view.certificate) {
        // Issued already, its answer lost on the way.
        certificate = view.certificate
        break
      } else if (!WAITING.includes(view.state))
        throw Error(ENDED[view.state] ?? 'The lease has ended (' + view.state + ')')
      if (now() > deadline) throw Error('Gave up: the lease was not ready in time')
      await unlessStopped(sleep(2000))
      try {
        view = await unlessStopped(client.request<View>('/v1/ssh/requests/' + id))
      } catch (e) {
        if (e === STOP || !transient(e)) throw e
      }
    }
    if (!/^ssh-ed25519-cert-v01@openssh\.com [A-Za-z0-9+/=]+$/.test(certificate.trim()))
      throw Error('Broker returned an unexpected certificate')
    writeFileSync(certFile, certificate.trim() + '\n', { mode: 0o600, flag: 'wx' })
    log('lease ready; connecting to ' + o.destination + ' as ' + principal)

    const argv = [
      '-i',
      keyFile,
      '-o',
      'CertificateFile=' + certFile,
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'IdentityAgent=none',
      '-o',
      'PasswordAuthentication=no',
      '-o',
      'KbdInteractiveAuthentication=no',
      '-l',
      principal,
      ...(o.mode === 'shell' ? ['-t'] : []),
      o.destination,
      ...(o.command.length ? ['--', ...o.command] : []),
    ]
    if (caught) throw STOP
    const code = await new Promise<number>((ok, fail) => {
      child = spawn(process.env.OPENPASSWORD_SSH_BIN || 'ssh', argv, { stdio: 'inherit' })
      child.once('error', (e) =>
        fail(
          (e as NodeJS.ErrnoException).code === 'ENOENT' ? Error('ssh was not found on PATH') : e,
        ),
      )
      child.once('exit', (status, signal) =>
        ok(status ?? 128 + (signal ? constants.signals[signal] : 0)),
      )
    })
    return caught ? 128 + constants.signals[caught] : code
  } catch (e) {
    if (e === STOP) return 128 + constants.signals[caught!]
    throw e
  } finally {
    // The signal handlers stay until this is done, so a second Ctrl-C cannot cut the cleanup short.
    try {
      // Ends a lease, or withdraws a request nobody has decided on. A lease already over needs nothing.
      if (id)
        await client.request('/v1/ssh/requests/' + id + ':end', {}).catch((e) => {
          if (refusal(e).code !== 'ssh_lease_ended')
            log('Could not end the lease ' + id + ': ' + (e as Error).message)
        })
    } finally {
      rmSync(dir, { recursive: true, force: true })
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
    }
  }
}

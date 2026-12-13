// `openpassword secret exec --env NAME=PROFILE [--env ...] -- COMMAND [ARGS...]`: reveal each named stored key to this
// computer, one grant (profile) per key, then start COMMAND with each key in its environment and nowhere else. Nothing
// is written to disk or printed, and a key is never in COMMAND's arguments. A key that cannot be revealed (refused,
// still waiting for the owner past the wait, or any error) means COMMAND is not started.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:os'

export const secretExecUsage = 'Usage: openpassword secret exec --env NAME=PROFILE [--env NAME=PROFILE ...] -- COMMAND [ARGS...]'
// The exit status when the owner has not answered within the wait; the command was not started.
export const secretWaitExit = 75
const revealOperation = 'stored_secret.reveal'
// Names a key may not take: they change how the command, or the programs it starts, are found and loaded.
export const reservedName = /^(PATH|HOME|SHELL|IFS|ENV|BASH_ENV|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|RUBYOPT|PERL5OPT|LD_\w*|DYLD_\w*|OPENPASSWORD_\w*)$/

type Revealing = {
  request<T>(path: string): Promise<T>
  invoke(
    connection_id: string,
    operation_id: string,
    args: Record<string, unknown>,
    idempotency_key: string,
    expect?: { external_identity: string; connection_revision: string },
  ): Promise<unknown>
}
export type SecretExecDeps = {
  // The client for one profile's grant (its tokens, and the host proof signed for each call).
  client: (profile: string) => Promise<Revealing>
  env?: NodeJS.ProcessEnv
  waitSeconds?: number
  pollMs?: number
}

export function parseSecretExec(args: string[], env: NodeJS.ProcessEnv) {
  const split = args.indexOf('--')
  if (split < 0 || split === args.length - 1) throw Error(secretExecUsage)
  const options = args.slice(0, split),
    command = args.slice(split + 1)
  const wanted: { name: string; profile: string }[] = []
  for (let i = 0; i < options.length; i += 2) {
    if (options[i] !== '--env' || options[i + 1] === undefined) throw Error(secretExecUsage)
    const match = /^([A-Za-z_][A-Za-z0-9_]{0,127})=([^=\s][^\s]{0,99})$/.exec(options[i + 1])
    if (!match) throw Error('Give each key as NAME=PROFILE: a variable name and the profile whose agent access reveals it')
    const [, name, profile] = match
    if (reservedName.test(name)) throw Error(name + ' cannot hold a revealed key')
    if (wanted.some((w) => w.name === name)) throw Error(name + ' is named twice')
    // A stale value (an old .env) must not be able to stand in for the key, or hide that it was never revealed.
    if (env[name] !== undefined) throw Error(name + ' is already set in this environment; unset it first')
    wanted.push({ name, profile })
  }
  if (!wanted.length) throw Error(secretExecUsage)
  return { wanted, command }
}

async function reveal(client: Revealing, key: string, waitMs: number, pollMs: number) {
  const caps = await client.request<{
    connection_id: string
    connection_revision: string
    external_identity: string
    operations: { id: string }[]
  }>('/v1/capabilities')
  if (!caps.operations.some((op) => op.id === revealOperation))
    throw Error('This profile cannot reveal a key (its agent access does not name ' + revealOperation + ')')
  const expect = { external_identity: caps.external_identity, connection_revision: caps.connection_revision }
  const until = Date.now() + waitMs
  for (;;) {
    // The same key each time: a repeat after the owner approves is the same request, not a new one.
    const answer = (await client.invoke(caps.connection_id, revealOperation, {}, key, expect)) as {
      status?: string
      result?: { secret?: string }
    }
    if (answer.status === 'confirmed' && typeof answer.result?.secret === 'string') return answer.result.secret
    if (answer.status !== 'approval_required') throw Error('The key was not revealed (' + String(answer.status) + ')')
    if (Date.now() >= until) throw new WaitExpired()
    await new Promise((done) => setTimeout(done, pollMs))
  }
}
class WaitExpired extends Error {
  // Read by the CLI's top level, which otherwise exits 1.
  readonly exitCode = secretWaitExit
  constructor() {
    super(
      'The owner has not approved the reveal yet, so the command was not started. An approval is for one run: after approving, run the command again',
    )
  }
}

// Returns the exit status of the command, or throws before starting it.
export async function secretExec(args: string[], deps: SecretExecDeps): Promise<number> {
  const env = deps.env ?? process.env
  const { wanted, command } = parseSecretExec(args, env)
  // The command's environment is this one as it was, plus the keys: asking sets the profile in the CLI's own.
  const base = { ...env }
  const seconds = deps.waitSeconds ?? Number(env.OPENPASSWORD_SECRET_WAIT ?? 120)
  // Checked before anything is asked for: a value that is not a number would make the wait never end.
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > 3600)
    throw Error('OPENPASSWORD_SECRET_WAIT must be a number of seconds from 0 to 3600')
  const waitMs = seconds * 1000
  const values: Record<string, string> = {}
  for (const { name, profile } of wanted) {
    try {
      values[name] = await reveal(await deps.client(profile), 'exec-' + randomUUID(), waitMs, deps.pollMs ?? 2000)
    } catch (e) {
      if (e instanceof WaitExpired) throw e
      // Say which variable, never what came back.
      throw Error(name + ': ' + (e instanceof Error ? e.message : 'not revealed'))
    }
  }
  const child = spawn(command[0], command.slice(1), { stdio: 'inherit', env: { ...base, ...values } })
  const forward = (signal: NodeJS.Signals) => () => child.kill(signal)
  const handlers = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map((s) => [s, forward(s)] as const)
  for (const [s, h] of handlers) process.on(s, h)
  return new Promise<number>((done, fail) => {
    child.on('error', (e) => {
      for (const [s, h] of handlers) process.off(s, h)
      fail(Error('Could not start the command: ' + (e as NodeJS.ErrnoException).code))
    })
    child.on('exit', (code, signal) => {
      for (const [s, h] of handlers) process.off(s, h)
      done(code ?? 128 + (signal ? (constants.signals[signal] ?? 0) : 0))
    })
  })
}

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { sshCommand } from '../packages/cli/ssh.ts'

const target = '5b0f0a3e-6c1d-4c8e-9a51-1d2a3b4c5d6e',
  id = 'a1b2c3d4-0000-4000-8000-000000000001',
  principal = 'op-abcdefghjkmn',
  certificate = 'ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQ='

// A fake ssh that records its arguments, the modes of the files it was given, and a copy of the key.
const root = mkdtempSync(join(tmpdir(), 'ssh-client-')),
  record = join(root, 'record'),
  leases = join(root, 'leases'),
  bin = join(root, 'ssh')
writeFileSync(
  bin,
  `#!/bin/sh
# GNU stat first: on Linux, stat -f means file system status and succeeds, so the BSD form first never falls back.
mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }
printf '%s\\n' "$@" > "$RECORD/argv"
key=$2
cert=\${4#CertificateFile=}
{ mode "$key"; mode "$cert"; mode "$(dirname "$key")"; } > "$RECORD/modes"
cp "$key" "$RECORD/key"
cp "$cert" "$RECORD/cert"
exit "$FAKE_SSH_EXIT"
`,
  { mode: 0o755 },
)
test.after(() => rmSync(root, { recursive: true, force: true }))
test.beforeEach(() => {
  rmSync(record, { recursive: true, force: true })
  mkdirSync(record)
  mkdirSync(leases, { recursive: true })
  Object.assign(process.env, {
    OPENPASSWORD_SSH_BIN: bin,
    OPENPASSWORD_SSH_DIR: leases,
    RECORD: record,
    FAKE_SSH_EXIT: '0',
  })
})

// A broker with no network: GET answers the next state in `states` (the last one repeats), `:issue` answers with
// `issues` in turn, and every call is kept.
function broker(states: string[], issues: (string | null)[] = [null]) {
  const calls: { path: string; body?: any }[] = []
  let clock = 0
  const view = (state: string) => ({
    id,
    state,
    principal,
    intent_sha256: 'f'.repeat(64),
    approve_by: new Date(600_000).toISOString(),
    lease_end: null,
  })
  const client = {
    async request<T>(path: string, body?: unknown): Promise<T> {
      calls.push({ path, body })
      if (path === '/v1/ssh/requests') return view('requested') as T
      if (path === '/v1/ssh/requests/' + id)
        return view(states.length > 1 ? states.shift()! : states[0]) as T
      if (path.endsWith(':end')) return { id, state: 'ending' } as T
      if (path.endsWith(':issue')) {
        const code = issues.length > 1 ? issues.shift() : issues[0]
        if (code) throw Object.assign(Error('Broker returned 409'), { status: 409, code })
        return { certificate, principal, lease_end: '', valid_after: '', valid_before: '' } as T
      }
      throw Error('unexpected ' + path)
    },
  }
  const options = {
    sleep: async () => {
      clock += 2000
    },
    now: () => clock,
    log: () => {},
  }
  return { client, calls, options }
}
const argv = () => readFileSync(join(record, 'argv'), 'utf8').trimEnd().split('\n')

test('happy path: exact ssh arguments, private files, lease ended, nothing left, exit code passed on', async () => {
  const { client, calls, options } = broker(['approved', 'creating', 'ready'])
  process.env.FAKE_SSH_EXIT = '7'
  const code = await sshCommand(
    client,
    ['run', target, 'box1', '--minutes', '10', '--login-minutes', '20', '--', 'uname', '-a'],
    options,
  )
  assert.equal(code, 7)
  const a = argv(),
    key = a[1]
  assert.deepEqual(a, [
    '-i',
    key,
    '-o',
    'CertificateFile=' + join(key, '..', 'key-cert.pub'),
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
    'box1',
    '--',
    'uname',
    '-a',
  ])
  assert.ok(key.startsWith(leases + '/openpassword-ssh-'))
  assert.deepEqual(readFileSync(join(record, 'modes'), 'utf8').split('\n').slice(0, 3), [
    '600',
    '600',
    '700',
  ])
  assert.equal(readFileSync(join(record, 'cert'), 'utf8'), certificate + '\n')
  const ask = calls[0].body
  assert.equal(ask.target_id, target)
  assert.equal(ask.lease_seconds, 600)
  assert.equal(ask.login_seconds, 600, 'login time is capped at the lease')
  assert.equal(ask.purpose, 'openpassword ssh run box1')
  assert.match(ask.idempotency_key, /^[A-Za-z0-9_-]{16,100}$/)
  assert.match(ask.public_key, /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]+=*$/)
  assert.deepEqual(calls.map((c) => c.path).slice(-2), [
    '/v1/ssh/requests/' + id + ':issue',
    '/v1/ssh/requests/' + id + ':end',
  ])
  assert.equal(existsSync(join(key, '..')), false)
  assert.deepEqual(readdirSync(leases), [])
})

test('shell adds -t; a host not ready yet is asked again', async () => {
  const { client, calls, options } = broker(
    ['ready'],
    ['ssh_host_not_ready', 'ssh_host_not_ready', null],
  )
  assert.equal(await sshCommand(client, ['shell', target, 'box1'], options), 0)
  assert.deepEqual(argv().slice(-4), ['-l', principal, '-t', 'box1'])
  assert.equal(calls.filter((c) => c.path.endsWith(':issue')).length, 3)
  assert.equal(calls[0].body.lease_seconds, 3600)
  assert.equal(calls[0].body.login_seconds, 300)
  assert.ok(calls.at(-1)!.path.endsWith(':end'))
  assert.deepEqual(readdirSync(leases), [])
})

test('a denied request runs no ssh, is ended, and leaves nothing behind', async () => {
  const { client, calls, options } = broker(['requested', 'denied'])
  await assert.rejects(sshCommand(client, ['run', target, 'box1', '--', 'true'], options), /denied/)
  assert.equal(existsSync(join(record, 'argv')), false)
  assert.ok(calls.at(-1)!.path.endsWith(':end'))
  assert.deepEqual(readdirSync(leases), [])
})

test('a final refusal at issue gives up', async () => {
  const { client, options } = broker(['ready'], ['ssh_target_changed'])
  await assert.rejects(sshCommand(client, ['run', target, 'box1'], options), /target changed/)
  assert.equal(existsSync(join(record, 'argv')), false)
  assert.deepEqual(readdirSync(leases), [])
})

test('no approval by approve_by plus 150 seconds gives up', async () => {
  const { client, calls, options } = broker(['requested'])
  await assert.rejects(sshCommand(client, ['run', target, 'box1'], options), /not ready in time/)
  assert.ok(calls.length > 300)
  assert.ok(calls.at(-1)!.path.endsWith(':end'))
  assert.deepEqual(readdirSync(leases), [])
})

test('SIGTERM while waiting withdraws the request and exits 143', async () => {
  const { client, calls, options } = broker(['requested'])
  options.sleep = async () => {
    process.emit('SIGTERM', 'SIGTERM')
  }
  assert.equal(await sshCommand(client, ['run', target, 'box1'], options), 143)
  assert.ok(calls.at(-1)!.path.endsWith(':end'))
  assert.deepEqual(readdirSync(leases), [])
  assert.equal(process.listenerCount('SIGTERM'), 0)
})

test('bad arguments are refused before anything is asked', async () => {
  const { client, calls, options } = broker(['ready'])
  for (const args of [
    ['run', target],
    ['run', '-deploy', 'box1'],
    ['run', ' deploy-profrod-site', 'box1'],
    ['run', 'x'.repeat(101), 'box1'],
    ['run', target, 'root@box1'],
    ['run', target, '-oProxyCommand=x'],
    ['run', target, 'box1', '--minutes', '4'],
    ['shell', target, 'box1', '--', 'ls'],
  ])
    await assert.rejects(sshCommand(client, args, options))
  // A malformed TARGET is refused with a pointer to the list of targets.
  await assert.rejects(sshCommand(client, ['run', '-deploy', 'box1'], options), /`openpassword ssh targets` lists them/)
  assert.equal(calls.length, 0)
  assert.deepEqual(readdirSync(leases), [])
})

test('the private key is a valid OpenSSH key for the public key that was sent', async (t) => {
  const { client, calls, options } = broker(['ready'])
  await sshCommand(client, ['run', target, 'box1'], options)
  const copy = join(record, 'key')
  chmodSync(copy, 0o600)
  assert.match(
    readFileSync(copy, 'utf8'),
    /^-----BEGIN OPENSSH PRIVATE KEY-----\n[\s\S]+\n-----END OPENSSH PRIVATE KEY-----\n$/,
  )
  let derived: string
  try {
    derived = execFileSync('ssh-keygen', ['-y', '-f', copy], { encoding: 'utf8' })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return t.skip('ssh-keygen is not installed')
    throw e
  }
  assert.equal(derived.trim().split(' ').slice(0, 2).join(' '), calls[0].body.public_key)
})

test('a target named for its purpose is asked for by name, and the list prints what the grant may use', async () => {
  const { client, calls, options } = broker(['ready'])
  process.env.FAKE_SSH_EXIT = '0'
  assert.equal(await sshCommand(client, ['run', 'deploy-profrod-site', 'box1', '--', 'true'], options), 0)
  assert.equal(calls[0].body.target, 'deploy-profrod-site')
  assert.equal(calls[0].body.target_id, undefined)

  const printed: string[] = []
  const log = console.log
  console.log = (line: string) => void printed.push(line)
  try {
    const listing = {
      async request<T>(path: string, body?: unknown): Promise<T> {
        assert.equal(path, '/v1/ssh/targets')
        assert.equal(body, undefined)
        return {
          targets: [{ name: 'gate-production-04', id: target, gate: true, lease_max: 10800, login_max: 900 }],
        } as T
      },
    }
    assert.equal(await sshCommand(listing, ['targets']), 0)
  } finally {
    console.log = log
  }
  assert.deepEqual(printed, ['gate-production-04\t' + target + '\tgate\tup to 180 min'])
})

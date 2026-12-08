import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The deploy wrapper, run with sudo replaced by a recorder: what reaches the deploy entry point, and what never does.
function harness(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'op-deploy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sudo = join(dir, 'sudo'),
    record = join(dir, 'argv'),
    input = join(dir, 'stdin')
  writeFileSync(sudo, `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\ncat > '${input}'\n`)
  chmodSync(sudo, 0o755)
  const wrapper = join(dir, 'deploy-wrapper.sh')
  const source = readFileSync('deploy/keeper/deploy-wrapper.sh', 'utf8')
  assert.equal(source.split('/usr/bin/sudo').length, 3, 'sudo is called in exactly two places')
  writeFileSync(wrapper, source.replaceAll('/usr/bin/sudo', sudo))
  chmodSync(wrapper, 0o755)
  const run = (request: string | undefined, stdin = '') => {
    rmSync(record, { force: true })
    rmSync(input, { force: true })
    const env: Record<string, string> = { PATH: '/usr/bin:/bin' }
    if (request !== undefined) env.SSH_ORIGINAL_COMMAND = request
    const r = spawnSync('/bin/sh', [wrapper], { env: { ...env, NODE_ENV: 'test' }, input: stdin, encoding: 'utf8' })
    let argv: string[] | null = null
    try {
      argv = readFileSync(record, 'utf8').trimEnd().split('\n')
    } catch {}
    return { status: r.status, stderr: r.stderr, argv, stdin: argv ? readFileSync(input, 'utf8') : null }
  }
  return run
}

const a = 'a'.repeat(40),
  b = 'b'.repeat(40),
  c = 'c'.repeat(64)
// As root, through the group's one sudo rule: the actuator refuses any other user.
const entry = ['-n', '--', '/usr/local/libexec/profrod/activate-v1.py']

test('the deploy wrapper passes status and a well-formed activate, with the release on standard input', (t) => {
  const run = harness(t)
  const status = run('status')
  assert.equal(status.status, 0, status.stderr)
  assert.deepEqual(status.argv, [...entry, 'status'])
  const activate = run(`activate ${a} ${b} ${c}`, 'tar.gz bytes')
  assert.equal(activate.status, 0, activate.stderr)
  assert.deepEqual(activate.argv, [...entry, 'activate', a, b, c])
  assert.equal(activate.stdin, 'tar.gz bytes')
})

test('the deploy wrapper refuses anything else and reaches nothing', (t) => {
  const run = harness(t)
  for (const request of [
    undefined,
    '',
    'sh',
    'status now',
    'activate',
    `activate ${a} ${b}`,
    `activate ${a} ${b} ${c} extra`,
    `activate ${a.toUpperCase()} ${b} ${c}`,
    `activate ${a.slice(1)} ${b} ${c}`,
    `activate ${a} ${b} ${c.slice(1)}x`,
    `activate ${a};id ${b} ${c}`,
    `activate $(id) ${b} ${c}`,
    `activate * ${b} ${c}`,
    `status; id`,
    `--help`,
  ]) {
    const r = run(request)
    assert.equal(r.status, 64, String(request))
    assert.equal(r.argv, null, String(request))
    assert.match(r.stderr, /^Only: status \| activate/, String(request))
  }
})

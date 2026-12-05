import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const edge = (name: string) => readFileSync(join('deploy/edge', name), 'utf8')

test('the Caddy site forwards to the port the console unit listens on', () => {
  const unit = readFileSync('deploy/systemd/openpassword-web.service', 'utf8')
  const port = unit.match(/\bnext start -H 127\.0\.0\.1 -p (\d+)/)?.[1]
  assert.ok(port)
  const targets = [...edge('Caddyfile').matchAll(/^\s*reverse_proxy (\S+)$/gm)].map((m) => m[1])
  assert.deepEqual(targets, ['127.0.0.1:' + port])
  assert.match(edge('Caddyfile'), /^vault\.example\.com \{$/m)
})

test('the network policy example parses and opens only SSH and HTTPS', () => {
  const body = edge('network-policy.example.hujson')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/,(\s*[\]}])/g, '$1')
  const policy = JSON.parse(body) as { grants: { ip: string[] }[] }
  assert.deepEqual([...new Set(policy.grants.flatMap((g) => g.ip))].sort(), ['tcp:22', 'tcp:443'])
})

test('the boot wait succeeds once the interface has an address and fails without one', () => {
  const line = edge('caddy-wait-for-interface.conf').match(/^ExecStartPre=\/bin\/sh -c '(.*)'$/m)?.[1]
  assert.ok(line)
  // systemd turns $$ into $ before the shell sees it.
  const script = line.replaceAll('$$', '$')
  // Stand-ins for ip and sleep, left in the temporary folder for the system to clear.
  const dir = mkdtempSync(join(tmpdir(), 'op-edge-'))
  const stub = (name: string, body: string) => {
    writeFileSync(join(dir, name), '#!/bin/sh\n' + body + '\n')
    chmodSync(join(dir, name), 0o755)
  }
  stub('sleep', 'exit 0')
  const run = () =>
    execFileSync('/bin/sh', ['-c', script], {
      env: { ...process.env, PATH: dir + ':/usr/bin:/bin', OPENPASSWORD_BIND_INTERFACE: 'example0' },
    })
  stub('ip', 'echo "2: example0 inet 192.0.2.10/32"')
  run()
  stub('ip', 'exit 1')
  assert.throws(run)
})

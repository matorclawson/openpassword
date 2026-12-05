import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const secret = 'OPENPASSWORD_WEB_ORIGIN=https://not-to-be-printed.example.com'

const socket = (address: string, pid: number) =>
  'LISTEN 0 511 ' + address + ' 0.0.0.0:* users:(("node",pid=' + pid + ',fd=18))'

// Stand-ins for a healthy installation on non-default ports. Each test replaces what it needs.
const healthy: Record<string, string> = {
  id: 'echo 0',
  systemctl: `case "$*" in
"is-active --quiet "*) exit 0 ;;
*Environment*) echo "OPENPASSWORD_HOME=/var/lib/openpassword ${secret} OPENPASSWORD_PORT=4200" ;;
*ExecStart*) echo "{ path=/opt/node ; argv[]=/opt/node next start -H 127.0.0.1 -p 3100 ; ignore_errors=no }" ;;
*) exit 1 ;;
esac`,
  ss: `echo '${socket('127.0.0.1:4200', 11)}'
echo '${socket('[::1]:3100', 22)}'
echo '${socket('0.0.0.0:22', 33)}'`,
  ps: `case "$*" in
*11) echo openpassword-broker.service ;;
*22 | *23) echo openpassword-web.service ;;
*33) echo ssh.service ;;
*) exit 1 ;;
esac`,
  curl: `echo '{"status":"ok"}'`,
  stat: 'echo 700',
}

// The stand-in folders are left for the system to clear.
function verify(changes: Record<string, string> = {}, args: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'op-verify-'))
  for (const [name, body] of Object.entries({ ...healthy, ...changes })) {
    writeFileSync(join(dir, name), '#!/bin/sh\n' + body + '\n')
    chmodSync(join(dir, name), 0o755)
  }
  const run = spawnSync('/bin/sh', [resolve('deploy/verify-install.sh'), ...args], {
    env: { ...process.env, PATH: dir },
    encoding: 'utf8',
    timeout: 30000,
  })
  return { code: run.status, out: run.stdout + run.stderr }
}

test('a healthy installation on its own ports passes and prints no setting', () => {
  const { code, out } = verify()
  assert.equal(code, 0, out)
  assert.match(out, /^ok {4}both units listen on loopback only$/m)
  assert.match(out, /^ok {4}state directory is closed/m)
  assert.doesNotMatch(out, /FAIL|not-to-be-printed/)
})

test('each broken condition fails', () => {
  const cases: [Record<string, string>, RegExp][] = [
    [{ id: 'echo 1000' }, /run as root/],
    [{ systemctl: 'exit 1' }, /port could not be read from the unit/],
    [{ ss: 'exit 1' }, /ss failed/],
    [{ ss: 'exit 0' }, /ss reported nothing/],
    [{ ps: 'exit 1' }, /could not tell which unit/],
    // A further listener of a unit, on another port and beyond loopback.
    [{ ss: healthy.ss + `\necho '${socket('0.0.0.0:9000', 23)}'` }, /web\.service listens beyond loopback on 0\.0\.0\.0:9000/],
    [{ ss: healthy.ss + `\necho '${socket('*:4200', 11)}'` }, /broker\.service listens beyond loopback/],
    [{ ss: `echo '${socket('127.0.0.1:4141', 11)}'` }, /broker is not listening on port 4200/],
    [{ curl: `echo '{"status":"draining"}'` }, /broker health is not ok/],
    [{ curl: 'exit 7' }, /health does not answer/],
    [{ stat: 'echo 750' }, /mode 750 lets group or others in/],
    [{ stat: 'exit 1' }, /mode could not be read/],
  ]
  for (const [changes, line] of cases) {
    const { code, out } = verify(changes)
    assert.equal(code, 1, out)
    assert.match(out, line)
    assert.doesNotMatch(out, /not-to-be-printed/)
  }
})

test('from outside, HTTPS must answer and the service ports must be closed', () => {
  const args = ['--outside', 'vault.example.com', '3100', '4200']
  const curl = (ports: number) => `case "$*" in *https://*) exit 0 ;; *) exit ${ports} ;; esac`
  for (const closed of [7, 28]) assert.equal(verify({ curl: curl(closed) }, args).code, 0)
  assert.match(verify({ curl: curl(0) }, args).out, /port 3100 is reachable/)
  const unresolved = verify({ curl: curl(6) }, args)
  assert.equal(unresolved.code, 1)
  assert.match(unresolved.out, /could not be checked \(curl exit 6\)/)
  assert.equal(verify({ curl: 'exit 7' }, args).code, 1)
  assert.equal(verify({}, ['--outside', 'a/b', '1', '2']).code, 2)
  assert.equal(verify({}, ['--outside', 'vault.example.com']).code, 2)
})

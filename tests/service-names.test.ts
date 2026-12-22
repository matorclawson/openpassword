import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path: string) => readFileSync(path, 'utf8')
// A unit's lines without comments, blank lines and the alias, which is what the two names must share.
const body = (text: string) =>
  text
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.startsWith('#') && !line.startsWith('Alias='))
    .join('\n')

test('each unit renamed to ac.zeo.openpassword.<service> is the old unit plus an alias, so the two cannot drift apart', () => {
  const pairs: [string, string, string, [string, string][]][] = [
    ['deploy/systemd/openpassword-broker.service', 'deploy/systemd/ac.zeo.openpassword.broker.service', 'openpassword-broker.service', []],
    [
      'deploy/systemd/openpassword-web.service',
      'deploy/systemd/ac.zeo.openpassword.console.service',
      'openpassword-web.service',
      [['openpassword-broker.service', 'ac.zeo.openpassword.broker.service']],
    ],
    ['deploy/host/openpassword-host.service', 'deploy/host/ac.zeo.openpassword.host.service', 'openpassword-host.service', []],
  ]
  for (const [old, now, alias, renamed] of pairs) {
    let expected = body(read(old))
    for (const [from, to] of renamed) expected = expected.replaceAll(from, to)
    assert.equal(body(read(now)), expected, now)
    assert.match(read(now), new RegExp('^Alias=' + alias.replaceAll('.', '\\.') + '$', 'm'), now)
    // The old file is untouched: no alias, and nothing says it is deprecated inside it, since upgrade compares units as written.
    assert.doesNotMatch(read(old), /^Alias=/m)
  }
})

test('the lease keeper and the proxy are named for the standard, and each name is used by one service', () => {
  assert.match(read('deploy/keeper/ac.zeo.openpassword.leasekeeper.plist'), /<key>Label<\/key><string>ac\.zeo\.openpassword\.leasekeeper<\/string>/)
  assert.match(read('deploy/keeper/ac.zeo.openpassword.leasekeeper.service'), /^Alias=openpassword-keeper\.service$/m)
  assert.match(read('deploy/proxy/ac.zeo.openpassword.proxy.plist'), /<key>Label<\/key><string>ac\.zeo\.openpassword\.proxy<\/string>/)
  assert.match(read('deploy/proxy/ac.zeo.openpassword.proxy.service'), /^ExecStart=.*openpassword host proxy 4180$/m)
  // The key-file keeper has the name `keeper`; the lease keeper must not also claim it.
  assert.doesNotMatch(read('deploy/keeper/ac.zeo.openpassword.leasekeeper.plist'), /ac\.zeo\.openpassword\.keeper</)
  assert.match(read('deploy/macos/install-daemons.sh'), /plist ac\.zeo\.openpassword\.keeper secret keeper/)
})

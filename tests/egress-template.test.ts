import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const lines = (path: string) =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')

const template = lines('deploy/egress/openpassword-broker-egress.conf')
const active = template.filter((line) => !line.startsWith('#'))

test('the drop-in denies only link-local until someone edits it', () => {
  assert.deepEqual(active, ['[Service]', 'IPAddressDeny=link-local'])
  assert.ok(template.some((line) => line.startsWith('# IPAddressDeny=10.0.0.0/8 ')))
  assert.ok(template.some((line) => line.startsWith('# RestrictAddressFamilies=')))
})

test('the drop-in neither repeats nor overrides a line of the broker unit, and nothing installs it', () => {
  const key = (line: string) => line.split('=')[0]
  const unit = new Set(lines('deploy/systemd/openpassword-broker.service').map(key))
  for (const line of active.slice(1)) assert.ok(!unit.has(key(line)), line)
  for (const path of ['deploy/upgrade.sh', 'deploy/upgrade.ts', 'scripts/package.sh'])
    assert.doesNotMatch(readFileSync(path, 'utf8'), /egress\.conf|deploy\/egress/, path)
})

test('the broker unit has no IPAddressAllow, which would win over the drop-in deny', () => {
  const unit = lines('deploy/systemd/openpassword-broker.service').map((line) => line.trim())
  assert.ok(!unit.some((line) => /^IPAddressAllow\s*=/.test(line)))
})

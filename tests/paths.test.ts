import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stateDir } from '../packages/client/paths.ts'

test('state goes under ZEO_ROOT unless only the earlier place holds state', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'paths-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'zeo'),
    earlier = join(base, 'home', '.openpassword'),
    place = join(root, 'state', 'openpassword')
  // No ZEO_ROOT: the earlier place, as documented.
  assert.equal(stateDir('openpassword', earlier, {}), earlier)
  // A ZEO_ROOT and nothing yet anywhere: the root.
  assert.equal(stateDir('openpassword', earlier, { ZEO_ROOT: root }), place)
  // Empty directories hold no state: still the root.
  mkdirSync(earlier, { recursive: true })
  mkdirSync(place, { recursive: true })
  assert.equal(stateDir('openpassword', earlier, { ZEO_ROOT: root }), place)
  // State in the earlier place is used where it is, even with an empty directory already in the root.
  writeFileSync(join(earlier, 'master.key'), 'x')
  assert.equal(stateDir('openpassword', earlier, { ZEO_ROOT: root }), earlier)
  // State in both: refused, naming both, rather than one silently hiding the other.
  writeFileSync(join(place, 'master.key'), 'y')
  assert.throws(
    () => stateDir('openpassword', earlier, { ZEO_ROOT: root }),
    (e: Error) => e.message.includes(earlier) && e.message.includes(place),
  )
  // State only in the root: the root.
  rmSync(earlier, { recursive: true })
  assert.equal(stateDir('openpassword', earlier, { ZEO_ROOT: root }), place)
  assert.throws(() => stateDir('openpassword', earlier, { ZEO_ROOT: 'relative/zeo' }))
  assert.throws(() => stateDir('../x', earlier, { ZEO_ROOT: root }))
})

test("another tool's entries in the earlier place are not this tool's state", (t) => {
  const base = mkdtempSync(join(tmpdir(), 'paths-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'zeo'),
    earlier = join(base, 'home', '.config', 'openpassword'),
    place = join(root, 'state', 'openpassword-cli')
  // Only an enrolled host in the earlier place: the CLI's state goes under the root.
  mkdirSync(join(earlier, 'hosts'), { recursive: true })
  writeFileSync(join(earlier, 'hosts', 'host.json'), 'h')
  assert.equal(stateDir('openpassword-cli', earlier, { ZEO_ROOT: root }, ['hosts']), place)
  // With CLI state already in the root, the host's folder does not make it refuse.
  mkdirSync(place, { recursive: true })
  writeFileSync(join(place, 'origin.json'), 'c')
  assert.equal(stateDir('openpassword-cli', earlier, { ZEO_ROOT: root }, ['hosts']), place)
  // Without naming it, the host's folder still counts, as before.
  assert.throws(() => stateDir('openpassword-cli', earlier, { ZEO_ROOT: root }))
  // Real CLI state next to it in the earlier place still counts: both hold state, refused.
  writeFileSync(join(earlier, 'origin.json'), 'e')
  assert.throws(() => stateDir('openpassword-cli', earlier, { ZEO_ROOT: root }, ['hosts']))
  // And alone it is used where it is.
  rmSync(place, { recursive: true })
  assert.equal(stateDir('openpassword-cli', earlier, { ZEO_ROOT: root }, ['hosts']), earlier)
})

test('a leftover request does not conflict with the identity in the other place', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'paths-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'zeo'),
    earlier = join(base, 'hosts'),
    place = join(root, 'state', 'openpassword-host')
  const settled = { active: /\.json$/, leftover: /\.json\.(pending|lock)$/ }
  const at = () => stateDir('openpassword-host', earlier, { ZEO_ROOT: root }, [], settled)
  mkdirSync(earlier, { recursive: true })
  mkdirSync(place, { recursive: true })
  writeFileSync(join(earlier, 'a.json'), 'i')
  writeFileSync(join(place, 'a.json.pending'), 'p')
  writeFileSync(join(place, 'a.json.lock'), '')
  assert.equal(at(), earlier)
  // Anything else beside the leftover is state: refused.
  writeFileSync(join(place, 'a.json.removed-1'), 'r')
  assert.throws(at)
  rmSync(join(place, 'a.json.removed-1'))
  // The other way round.
  writeFileSync(join(place, 'a.json'), 'i')
  rmSync(join(earlier, 'a.json'))
  writeFileSync(join(earlier, 'a.json.pending'), 'p')
  assert.equal(at(), place)
  // Two identities, or none, cannot be told apart.
  writeFileSync(join(earlier, 'a.json'), 'i')
  assert.throws(at)
  rmSync(join(earlier, 'a.json'))
  rmSync(join(place, 'a.json'))
  assert.throws(at)
})

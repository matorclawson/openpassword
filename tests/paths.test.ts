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

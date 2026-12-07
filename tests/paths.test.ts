import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stateDir } from '../packages/client/paths.ts'

test('state goes under ZEO_ROOT, except where a host already keeps it in the earlier place', () => {
  const base = mkdtempSync(join(tmpdir(), 'paths-'))
  const root = join(base, 'zeo'),
    earlier = join(base, 'home', '.openpassword')
  // No ZEO_ROOT: the earlier place, as documented.
  assert.equal(stateDir('openpassword', earlier, {}), earlier)
  // A ZEO_ROOT and nothing yet anywhere: the root.
  assert.equal(
    stateDir('openpassword', earlier, { ZEO_ROOT: root }),
    join(root, 'state', 'openpassword'),
  )
  // State already in the earlier place is used where it is, not lost.
  mkdirSync(earlier, { recursive: true })
  assert.equal(stateDir('openpassword', earlier, { ZEO_ROOT: root }), earlier)
  // Once the root holds it, the root wins.
  mkdirSync(join(root, 'state', 'openpassword'), { recursive: true })
  assert.equal(
    stateDir('openpassword', earlier, { ZEO_ROOT: root }),
    join(root, 'state', 'openpassword'),
  )
  assert.throws(() => stateDir('openpassword', earlier, { ZEO_ROOT: 'relative/zeo' }))
  assert.throws(() => stateDir('../x', earlier, { ZEO_ROOT: root }))
})

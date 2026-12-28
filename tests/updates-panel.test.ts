import test from 'node:test'
import assert from 'node:assert/strict'
import { inOrder, releaseKey, stillPending } from '../app/updates-state.ts'

test('a confirmation names one release, also when the version stays and the bytes change', () => {
  const seen = { version: '0.6.0', commit: 'a', sha256: 'b' }
  assert.equal(releaseKey(seen), releaseKey({ ...seen }))
  for (const other of [{ version: '0.6.1' }, { commit: 'c' }, { sha256: 'd' }])
    assert.notEqual(releaseKey(seen), releaseKey({ ...seen, ...other }))
})

test('an accepted upgrade stays pending until a read started after it has answered', () => {
  // Accepted when read 3 was the last one started.
  assert.equal(stillPending(3, 2), 3)
  assert.equal(stillPending(3, 3), 3)
  assert.equal(stillPending(3, 4), null)
  assert.equal(stillPending(null, 4), null)
})

test('an older answer arriving after a newer one is dropped', () => {
  const newest = inOrder()
  assert.equal(newest(1), true)
  assert.equal(newest(3), true)
  assert.equal(newest(2), false)
  assert.equal(newest(4), true)
})

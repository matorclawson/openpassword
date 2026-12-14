import assert from 'node:assert/strict'
import test from 'node:test'
import { revokeTarget } from '../app/revoke-target.ts'

const lists = {
  connections: [{ id: 'c1', label: 'Posts' }],
  grants: [{ id: 'g1', label: 'Writer' }],
  members: [{ id: 'm1', label: 'Sam' }],
}

test('each kind of item is revoked at its own route', () => {
  assert.deepEqual(
    ['c1', 'g1', 'm1'].map((id) => [revokeTarget(lists, id)?.path, revokeTarget(lists, id)?.label]),
    [
      ['connections', 'Posts'],
      ['grants', 'Writer'],
      ['members', 'Sam'],
    ],
  )
})

test('an item that has left the lists is not taken for a member', () => {
  assert.equal(revokeTarget(lists, 'c2'), undefined)
})

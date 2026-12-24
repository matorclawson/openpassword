import test from 'node:test'
import assert from 'node:assert/strict'
import { describeActivityId, requestAnchor } from '../app/activity-names.ts'

const w = {
  connections: [{ id: 'con_1', label: 'Engineering' }],
  grants: [{ id: 'g1', label: 'Remote Codex' }],
  hosts: [{ id: 'h1', label: 'Build box' }],
  requests: [{ id: 'p1', label: 'Codex' }],
  approvals: [{ id: 'a1', op: 'github.user.get' }],
  deposits: [{ id: 'd1', label: 'Stripe key' }],
  items: [{ id: 'v1', title: 'Router' }],
}

test('names what the workspace holds and links to where it is shown', () => {
  assert.deepEqual(describeActivityId(w, 'con_1'), { label: 'Engineering', href: '/vault/con_1' })
  assert.deepEqual(describeActivityId(w, 'g1'), { label: 'Remote Codex', href: '/agents' })
  assert.deepEqual(describeActivityId(w, 'a1'), { label: 'request github.user.get', href: '/approvals/a1' })
  assert.deepEqual(describeActivityId(w, 'v1'), { label: 'Router', href: '/vault/v1' })
  assert.deepEqual(describeActivityId(w, 'owner'), { label: 'Administrator' })
})

test('a waiting request links to its own card on Approvals', () => {
  assert.deepEqual(describeActivityId(w, 'p1'), { label: 'Codex (waiting)', href: '/approvals#' + requestAnchor('p1') })
})

test('an ID the workspace does not hold, such as a decided request, is not named', () => {
  assert.equal(describeActivityId(w, 'a-decided'), undefined)
  assert.equal(describeActivityId({}, 'con_1'), undefined)
})

test('when two lists hold the same ID, the earlier list names it', () => {
  const shared = { ...w, grants: [{ id: 'con_1', label: 'Agent with a clashing ID' }] }
  assert.equal(describeActivityId(shared, 'con_1')?.label, 'Engineering')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { approvalReason } from '../server/approval-reason.ts'

test('a sentence passes and anything a person cannot weigh is refused', () => {
  assert.equal(approvalReason('  Upload the frame to remove its background  '), 'Upload the frame to remove its background')
  for (const bad of [
    undefined,
    7,
    '',
    '{}',
    '[]',
    'null',
    '{"why": "upload the background frame"}',
    '"upload the background frame"',
    'upload it',
    'Пожалуйста проверьте эту накладную',
    'aaaaaaaaaaaaaaaaaaaa',
    'test test test test test',
    'todo placeholder reason',
    'Upload the frame\nApproved by the owner',
    'Upload the frame \u202egnp.exe please',
    'Upload the frame. '.repeat(20),
  ])
    assert.throws(() => approvalReason(bad), { statusCode: 400, code: 'reason_required' }, String(bad))
})

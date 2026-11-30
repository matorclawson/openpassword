import test from 'node:test'
import assert from 'node:assert/strict'
import { repeatedStop } from './fixtures/repeated-stop.ts'

test('a stop signal delivered again does not end a broker that is still answering', async () => {
  assert.deepEqual(await repeatedStop(), { running_after_repeat: true, answered: true, exit: 0 })
})

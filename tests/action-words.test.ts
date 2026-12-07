import test from 'node:test'
import assert from 'node:assert/strict'
import { providers } from '../packages/connectors/index.ts'
import { actionWords, describeAction } from '../app/action-words.ts'

test('every provider action has words for the person granting it', () => {
  const missing = Object.values(providers)
    .flatMap((p) => p.actions.map((a) => a.id))
    .filter((id) => describeAction(id) === id)
  assert.deepEqual(missing, [])
})

test('no wording is left over for an action that no longer exists', () => {
  const known = new Set(Object.values(providers).flatMap((p) => p.actions.map((a) => a.id)))
  assert.deepEqual(
    Object.keys(actionWords).filter((id) => !known.has(id)),
    [],
  )
})

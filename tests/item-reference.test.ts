import test from 'node:test'
import assert from 'node:assert/strict'
import { itemReference } from '../app/item-reference.ts'

test('the copyable item reference names the item, its stable id and its workspace, and nothing secret', () => {
  const text = itemReference('OpenAI API key', 'item_0a1b2c3d-0000-4000-8000-000000000001', 'Team')
  assert.equal(
    text,
    'OpenPassword vault item "OpenAI API key" (id: item_0a1b2c3d-0000-4000-8000-000000000001, workspace: Team)',
  )
  // Two items with the same name differ by id, so an agent never has to guess.
  assert.notEqual(text, itemReference('OpenAI API key', 'item_other', 'Team'))
})

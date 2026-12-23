import test from 'node:test'
import assert from 'node:assert/strict'
import { askName, lengths } from '../app/item-access-names.ts'

test('the name an agent asks for comes from the item title, in the characters a name may have', () => {
  assert.equal(askName('deepgram'), 'deepgram')
  assert.equal(askName('  Team OpenAI key! '), 'Team-OpenAI-key')
  assert.equal(askName('café / prod'), 'caf-prod')
  assert.equal(askName('???'), 'key')
  assert.equal(askName('x'.repeat(300)).length, 100)
})

test('the lengths offered are the ones the rules accept, and signing is its own choice', () => {
  const hours = lengths.filter((l) => l.id !== 'signing').map((l) => l.hours)
  assert.deepEqual(hours, [1, 8, 24, 168])
  assert.ok(hours.every((h) => h >= 1 && h <= 720))
  assert.equal(lengths.at(-1)!.id, 'signing')
})

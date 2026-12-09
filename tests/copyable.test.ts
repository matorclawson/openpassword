import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isValidElement } from 'react'
import { CopyableValue } from '../app/copyable.tsx'

// The copy box is keyed by its value, so a changed value starts fresh instead of keeping the old "Copied".
test('CopyableValue keys its copy box by the value', () => {
  for (const value of ['first code', 'second code']) {
    const element = CopyableValue({ value, what: 'code' })
    assert.ok(isValidElement(element))
    assert.equal(element.key, value)
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { budgetMicro, dollars, microDollars, rateMicro } from '../app/money.ts'

test('typed dollars become exact millionths', () => {
  assert.equal(microDollars('5'), 5_000_000)
  assert.equal(microDollars('0.15'), 150_000)
  assert.equal(microDollars('.000001'), 1)
  assert.equal(microDollars('2.50'), 2_500_000)
  assert.equal(microDollars('0'), 0)
  assert.equal(microDollars('999999999.999999'), 999_999_999_999_999)
  for (const bad of ['', '.', '-1', '1,5', '1e3', '0.0000001', '1000000000', 'abc'])
    assert.throws(() => microDollars(bad), bad)
})

test('amounts read as dollars and keep small digits', () => {
  assert.equal(dollars(12_400_000), '$12.40')
  assert.equal(dollars(1), '$0.000001')
  assert.equal(dollars(0), '$0.00')
})

test('typed amounts stay within what the broker takes', () => {
  assert.equal(budgetMicro('0.000001'), 1)
  assert.equal(budgetMicro('1000000'), 1_000_000_000_000)
  for (const bad of ['0', '1000000.000001']) assert.throws(() => budgetMicro(bad), bad)
  assert.equal(rateMicro('0'), 0)
  assert.equal(rateMicro('1000'), 1_000_000_000)
  assert.throws(() => rateMicro('1000.000001'))
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { parseRules, ruleText } from '../app/http-api-text.ts'

test('rules read back as they were typed', () => {
  const rules = parseRules('get /v1/**\n\n  GET /v2/*  ', 'DELETE /v1/x')
  assert.deepEqual(rules, [
    { method: 'GET', path: '/v1/**', mode: 'allow' },
    { method: 'GET', path: '/v2/*', mode: 'allow' },
    { method: 'DELETE', path: '/v1/x', mode: 'ask' },
  ])
  assert.equal(ruleText(rules, 'allow'), 'GET /v1/**\nGET /v2/*')
  assert.equal(ruleText(rules, 'ask'), 'DELETE /v1/x')
  assert.throws(() => parseRules('/v1/x', ''), /METHOD \/path/)
  assert.throws(() => parseRules('', 'GET /a b'), /METHOD \/path/)
})

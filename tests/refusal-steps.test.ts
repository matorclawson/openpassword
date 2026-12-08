// Every connector refusal tells the agent what it can do next. The code stays the contract; the words may change.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { refusalNextStep } from '../packages/connectors/refusal-steps.ts'

// Codes the agent never sees as REQUEST_REFUSED: a moved connection is answered as CONNECTION_CHANGED.
const notRefusals = new Set(['connection_changed', 'connection_binding_changed', 'send_limit'])

test('every connector refusal code has a next step', () => {
  const source = ['packages/connectors/connector-reads.ts', 'packages/connectors/connector-sends.ts']
    .map((f) => readFileSync(f, 'utf8'))
    .join('\n')
  const codes = new Set(
    [...source.matchAll(/'((?:telegram|twilio|inbound|updates|send)_[a-z_]+)'/g)].map((m) => m[1]),
  )
  // Thrown by the broker itself, which holds the grant's send limit.
  for (const code of ['send_not_authorized', 'twilio_send_cap_zero', 'twilio_daily_cap_exhausted']) codes.add(code)
  for (const code of notRefusals) codes.delete(code)
  assert.ok(codes.size >= 21, [...codes].join(' '))
  for (const code of codes) {
    const step = refusalNextStep(code).next_step
    assert.equal(typeof step, 'string', code)
    assert.ok(step!.length > 20 && step!.length <= 200 && step!.endsWith('.'), code)
  }
})

test('the two send limits say when and whom to ask', () => {
  assert.match(refusalNextStep('twilio_daily_cap_exhausted').next_step!, /00:00 UTC.*owner/)
  assert.match(refusalNextStep('twilio_template_not_allowed').next_step!, /listed on this connection/)
})

test('an unknown code, or a name from an object prototype, has none', () => {
  for (const code of ['provider_unavailable', 'toString', '__proto__', 'constructor'])
    assert.deepEqual(refusalNextStep(code), {}, code)
})

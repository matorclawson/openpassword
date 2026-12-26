import test from 'node:test'
import assert from 'node:assert/strict'
import { agentAddress } from '../app/agent-address.ts'

test('only an address another computer can reach is handed to an agent', () => {
  assert.equal(agentAddress('https://pass.example.com'), 'https://pass.example.com')
  for (const own of ['http://localhost:3000', 'https://localhost', 'http://127.0.0.1:4141', 'https://127.1.2.3', 'http://[::1]:3000', 'https://a.localhost', 'http://pass.example.com'])
    assert.equal(agentAddress(own), null, own)
})

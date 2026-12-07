// The direct client treats an empty connector revision as the command line and MCP do: refused, never dropped.
import test from 'node:test'
import assert from 'node:assert/strict'
import { OpenPassword } from '../packages/client/index.ts'

test('an empty connector revision is refused before anything is sent', async (t) => {
  let sent = 0
  t.mock.method(globalThis, 'fetch', async () => {
    sent++
    return new Response('{}', { headers: { 'openpassword-protocol-version': '1' } })
  })
  const client = new OpenPassword('https://vault.example.com', 'token-example')
  await assert.rejects(client.invoke('con_1', 'github.user.get', {}, 'key-1', undefined, ''), /must not be empty/)
  assert.equal(sent, 0)
  // A stated revision and an absent one both go out as given.
  await client.invoke('con_1', 'github.user.get', {}, 'key-2', undefined, '3')
  await client.invoke('con_1', 'github.user.get', {}, 'key-3')
  assert.equal(sent, 2)
})

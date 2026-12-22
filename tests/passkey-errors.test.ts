import test from 'node:test'
import assert from 'node:assert/strict'
import { guardPasskey, passkeyFailure, PasskeyError } from '../app/passkeys-client.ts'

const dom = (name: string, message: string) => Object.assign(Error(message), { name })

test('a refused or closed passkey prompt shows a short sentence, never the browser’s own text', async () => {
  const raw = 'The request is not allowed by the user agent or the platform in the current context, possibly because the user denied permission.'
  for (const name of ['NotAllowedError', 'AbortError', 'InvalidStateError', 'NotSupportedError', 'SecurityError', 'ConstraintError']) {
    const failure = passkeyFailure(dom(name, raw))
    assert.ok(failure instanceof PasskeyError, name)
    assert.ok(failure.passkey && failure.message.length < 100 && !failure.message.includes('user agent'), name)
  }
  await assert.rejects(guardPasskey(() => Promise.reject(dom('NotAllowedError', raw))), (e: PasskeyError) => e.passkey === true && e.reason === 'NotAllowedError')
})

test('other errors pass through unchanged', async () => {
  assert.equal(passkeyFailure(Error('Broker returned 500')), undefined)
  const other = Error('network down')
  await assert.rejects(guardPasskey(() => Promise.reject(other)), (e) => e === other)
})

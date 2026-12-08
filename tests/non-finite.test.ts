import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hasNonFinite } from '../server/finite.ts'
import { service } from '../server/service.ts'

test('only a number that is not finite is found, at any depth', () => {
  assert.equal(hasNonFinite(JSON.parse('{"a":1e400}')), true)
  assert.equal(hasNonFinite(JSON.parse('{"a":[{"b":[0,-1e400]}]}')), true)
  assert.equal(hasNonFinite(JSON.parse('[[1e400]]')), true)
  assert.equal(
    hasNonFinite(JSON.parse('{"a":1e300,"b":-1.7976931348623157e308,"c":1e-400,"d":"1e400"}')),
    false,
  )
  assert.equal(hasNonFinite(undefined), false)
  assert.equal(hasNonFinite('1e400'), false)
  assert.equal(hasNonFinite(Buffer.from('1e400')), false)
  let deep: unknown[] = [1e400]
  for (let n = 0; n < 100000; n++) deep = [deep]
  assert.equal(hasNonFinite(deep), true)
})

test('every route that reads a JSON body refuses such a number before anything else', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-finite-'))
  const app = service(dir, undefined, async () => Response.json({ data: { id: '1' } }))
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  let cookie = '',
    bearer = ''
  const send = (url: string, payload: string) =>
    app.inject({
      method: 'POST',
      url,
      payload,
      headers: {
        'content-type': 'application/json',
        'openpassword-protocol-version': '1',
        cookie,
        authorization: 'Bearer ' + bearer,
      },
    })
  const login = await send(
    '/admin/login',
    JSON.stringify({ token: readFileSync(join(dir, 'operator.token'), 'utf8') }),
  )
  cookie = String(login.headers['set-cookie']).split(';')[0]
  const connection = (
    await send(
      '/admin/connections',
      JSON.stringify({
        provider: 'x',
        label: 'Example',
        external_identity: 'example',
        secret: 'test-secret-example',
      }),
    )
  ).json().connection_id
  const pair = (await send('/v1/device/authorizations', '{"device_name":"test device"}')).json()
  await send(
    '/admin/grants',
    JSON.stringify({
      label: 'test device',
      connection_id: connection,
      operations: ['x.publish'],
      hours: 1,
      user_code: pair.user_code,
    }),
  )
  bearer = (
    await send('/v1/device/token', JSON.stringify({ device_code: pair.device_code }))
  ).json().access_token
  const invoke = (key: string, args: string) =>
    send(
      '/v1/operations/x.publish:invoke',
      `{"connection_id":"${connection}","operation_id":"x.publish","idempotency_key":"${key}","arguments":${args}}`,
    )
  for (const args of [
    '{"text":"a","n":1e400}',
    '{"text":"a","n":-1e400}',
    '{"text":"a","n":{"deep":[1,[2,{"x":1e400}]]}}',
    '{"text":"a","n":[0,-1e400]}',
  ])
    assert.equal((await invoke('same-key', args)).statusCode, 400, args)
  // Nothing was recorded under the key: a valid request with it is a first request.
  assert.equal((await invoke('same-key', '{"text":"a"}')).json().status, 'approval_required')

  // Routes of every kind answer 400 for the number, and something else without it.
  const body = (n: string) =>
    `{"model":"m","input":[1,${n}],"messages":[{"role":"user","content":"a"}],"x":{"y":[${n}]}}`
  for (const url of [
    '/v1/chat/completions',
    '/v1/embeddings',
    '/v1/operations/x.publish:invoke',
    '/v1/connections/' + connection + '/availability',
    '/v1/device/authorizations',
    '/v1/device/token',
    '/v1/device/token/refresh',
    '/admin/connections',
    '/admin/grants',
    '/admin/workspaces',
  ]) {
    assert.equal((await send(url, body('1e400'))).statusCode, 400, url)
    assert.notEqual((await send(url, body('1e300'))).statusCode, 400, url)
  }

  // The door routes read the body as text. Their schemas turn such a number away as they turn away any other bad one.
  const principal = {
    principal_id: 'prn_user',
    incarnation: 1,
    authenticated_as: {
      host_id: 'host_test',
      host_incarnation: 1,
      os_account: 'example',
      account_incarnation: 1,
    },
  }
  const door = (number: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/operations/github.pr.update:invoke',
      payload: `{"connection_id":"role_editor","operation_id":"github.pr.update","idempotency_key":"${'i'.repeat(32)}","door_request_id":"request-01","on_behalf_of":${JSON.stringify(principal)},"arguments":{"repository":"example/project","number":${number},"title":"a"}}`,
      headers: {
        'content-type': 'application/json',
        'openpassword-protocol-version': '1',
        'openpassword-capabilities': 'github-keymaster',
        authorization: 'Bearer ' + bearer,
      },
    })
  assert.equal((await door('1')).statusCode, 503)
  assert.equal((await door('1e400')).statusCode, 422)
})

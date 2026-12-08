import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { invocation } from '../packages/schemas/index.ts'
import { canonical, requestHash } from '../server/request-digest.ts'
import { service } from '../server/service.ts'

const { cases } = JSON.parse(
  readFileSync(new URL('../contracts/v1/request-digest.json', import.meta.url), 'utf8'),
) as { cases: { name: string; request: string; canonical: string; request_digest: string }[] }
const sha = (text: string) => 'sha256:' + createHash('sha256').update(text, 'utf8').digest('hex')

test('every request digest case holds against the server code', () => {
  assert.ok(cases.length >= 15)
  for (const c of cases) {
    const b = invocation.parse(JSON.parse(c.request))
    const text = canonical([
      b.operation_id,
      b.arguments,
      b.expect ?? null,
      b.connector_revision ?? null,
    ])
    assert.equal(text, c.canonical, c.name)
    assert.equal(sha(c.canonical), c.request_digest, c.name)
    assert.equal('sha256:' + requestHash(b), c.request_digest, c.name)
  }
})

test('a receipt carries that digest of the request as sent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-digest-'))
  const app = service(dir, undefined, async () => Response.json({ data: { id: '1' } }))
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  let cookie = '',
    bearer = ''
  const call = async (url: string, payload: object | string, expected = 200) => {
    const response = await app.inject({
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
    assert.equal(response.statusCode, expected, response.body)
    return response
  }
  const login = await call('/admin/login', {
    token: readFileSync(join(dir, 'operator.token'), 'utf8'),
  })
  cookie = String(login.headers['set-cookie']).split(';')[0]
  const connection = (
    await call('/admin/connections', {
      provider: 'x',
      label: 'Example',
      external_identity: 'example',
      secret: 'test-secret-example',
    })
  ).json().connection_id
  const pair = (await call('/v1/device/authorizations', { device_name: 'test device' })).json()
  await call('/admin/grants', {
    label: 'test device',
    connection_id: connection,
    operations: ['x.publish'],
    hours: 1,
    user_code: pair.user_code,
  })
  bearer = (await call('/v1/device/token', { device_code: pair.device_code })).json().access_token
  const url = '/v1/operations/x.publish:invoke'
  // Sent as text, with escapes the canonical form writes as the characters themselves.
  const body = `{"idempotency_key":"digest-1","operation_id":"x.publish","connection_id":"${connection}",
    "arguments":{"text":"caf\\u00e9 \\u003c\\u0026\\u003e"}}`
  const first = (await call(url, body)).json()
  await call('/admin/approvals/' + first.execution_id, { approve: true })
  assert.equal(
    (await call(url, body)).json().receipt.request_digest,
    sha('["x.publish",{"text":"café <&>"},null,null]'),
  )
  await call(url, body.replace('"digest-1"', '"digest-2"').replace('"text"', '"__proto__":{},"text"'), 400)
})

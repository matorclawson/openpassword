import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { linkedinCommentary, linkedinCommentaryProblem } from '../server/linkedin.ts'
import { service } from '../server/service.ts'
import { store } from '../server/store.ts'

test('LinkedIn escapes each reserved character once, including input backslashes', () => {
  const reserved = '|{}@[]()<>#\\*_~'
  assert.equal(linkedinCommentary(reserved), Array.from(reserved, (char) => '\\' + char).join(''))
  assert.equal(linkedinCommentary('  👩‍💻\n\t<script>  '), '  👩‍💻\n\t\\<script\\>  ')
  assert.equal(linkedinCommentary('Pre-escaped \\#topic'), 'Pre-escaped ' + '\\'.repeat(3) + '#topic')
})

test('LinkedIn bounds the escaped UTF-16 length and refuses unsafe text', () => {
  assert.equal(linkedinCommentary('#'.repeat(1500))?.length, 3000)
  assert.equal(linkedinCommentary('#'.repeat(1501)), null)
  assert.equal(linkedinCommentary('😀'.repeat(1500))?.length, 3000)
  assert.equal(linkedinCommentary('😀'.repeat(1501)), null)
  for (const value of [undefined, '', ' \n\t', 'x\u0000', 'x\r', 'x\u2028', 'x\u202e', 'x\ud800', '\u200d', ' \u200d\n\u200d '])
    assert.equal(linkedinCommentary(value), null)
})

test('LinkedIn names the rule that refuses commentary', () => {
  assert.equal(linkedinCommentaryProblem('Ready'), null)
  assert.equal(linkedinCommentaryProblem(7), 'commentary must be text')
  assert.equal(linkedinCommentaryProblem('\u200d \u200d'), 'commentary has no visible text')
  assert.match(linkedinCommentaryProblem('line\r\nbreak') ?? '', /U\+000D/)
  assert.match(linkedinCommentaryProblem('x\u202e') ?? '', /U\+202E/)
  assert.equal(
    linkedinCommentaryProblem('#'.repeat(1501)),
    'commentary is 3002 UTF-16 units after escaping; the limit is 3000',
  )
})

test('LinkedIn requests awaiting dispatch before the upgrade need fresh approval after reopening', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-linkedin-upgrade-'))
  const sent: unknown[] = []
  const send: typeof fetch = async (url, init) => {
    assert.equal(String(url), 'https://api.linkedin.com/rest/posts')
    sent.push(JSON.parse(String(init?.body)))
    return new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:share:123' } })
  }
  let app = service(dir, undefined, send)
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  let cookie = '',
    bearer = ''
  async function post(url: string, payload: object, expected = 200) {
    const response = await app.inject({
      method: 'POST',
      url,
      payload,
      headers: {
        cookie,
        'openpassword-protocol-version': '1',
        ...(bearer ? { authorization: 'Bearer ' + bearer } : {}),
      },
    })
    assert.equal(response.statusCode, expected, response.body)
    return response
  }
  const login = await post('/admin/login', {
    token: readFileSync(join(dir, 'operator.token'), 'utf8'),
  })
  cookie = String(login.headers['set-cookie']).split(';')[0]
  const { connection_id } = (
    await post('/admin/connections', {
      provider: 'linkedin',
      label: 'Synthetic LinkedIn connection',
      external_identity: 'example',
      secret: 'synthetic-token',
    })
  ).json()
  const { device_code, user_code } = (
    await post('/v1/device/authorizations', { device_name: 'Synthetic editor' })
  ).json()
  await post('/admin/grants', {
    connection_id,
    user_code,
    label: 'Synthetic editor',
    operations: ['linkedin.post'],
    hours: 2,
  })
  bearer = (await post('/v1/device/token', { device_code })).json().access_token

  const url = '/v1/operations/linkedin.post:invoke'
  const args = {
    author: 'urn:li:person:example',
    commentary: 'Pre-escaped \\#topic',
    visibility: 'PUBLIC',
    distribution: { feedDistribution: 'MAIN_FEED' },
    lifecycleState: 'PUBLISHED',
  }
  const request = { connection_id, operation_id: 'linkedin.post', arguments: args }
  const pendingRequest = { ...request, idempotency_key: 'legacy-pending' }
  const approvedRequest = { ...request, idempotency_key: 'legacy-approved' }
  const pending = (await post(url, pendingRequest)).json()
  const approved = (await post(url, approvedRequest)).json()
  assert.equal(pending.status, 'approval_required')
  assert.equal(approved.status, 'approval_required')
  await post('/admin/approvals/' + approved.execution_id, { approve: true })
  await app.close()

  // Older brokers sealed the raw arguments as the preview without a commentary format marker.
  const { db, seal } = store(dir)
  try {
    const update = db.prepare('UPDATE runs SET preview=? WHERE id=?')
    for (const { execution_id: id } of [pending, approved])
      assert.equal(Number(update.run(seal(args, id + '/preview'), id).changes), 1)
  } finally {
    db.close()
  }
  app = service(dir, undefined, send)

  const refusal = { detail: 'Submit a new LinkedIn request for approval', public: true }
  const decision = await post('/admin/approvals/' + pending.execution_id, { approve: true }, 409)
  assert.deepEqual(decision.json(), refusal)
  for (const previous of [pendingRequest, approvedRequest])
    assert.deepEqual((await post(url, previous, 409)).json(), refusal)
  assert.equal(sent.length, 0)

  const corrected = {
    ...request,
    idempotency_key: 'fresh-literal-post',
    arguments: { ...args, commentary: 'Plain #topic' },
  }
  const fresh = (await post(url, corrected)).json()
  assert.equal(fresh.status, 'approval_required')
  assert.equal(sent.length, 0)
  await post('/admin/approvals/' + fresh.execution_id, { approve: true })
  assert.equal((await post(url, corrected)).json().status, 'confirmed')
  assert.deepEqual(sent, [{ ...args, commentary: 'Plain \\#topic' }])
})

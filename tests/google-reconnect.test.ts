import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { service } from '../server/service.ts'

// Reconnect signs in to Google again for a connection that exists: the new tokens land on that same connection, so
// its ID and the agent access built on it stay, and Google's return lands on Connections with a word about it.
test('Reconnect keeps the Google connection and its agent access, and refuses another account', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-reconnect-'))
  let email = 'person@example.com',
    issued = 0
  const api = service(
    dir,
    'http://localhost:3000',
    async (url) => {
      const u = new URL(String(url))
      if (u.host === 'oauth2.googleapis.com')
        return Response.json({
          access_token: 'example-token-' + ++issued,
          refresh_token: 'example-refresh-' + issued,
          expires_in: 3600,
        })
      if (u.host === 'openidconnect.googleapis.com')
        return Response.json({ email, email_verified: true })
      return Response.json({})
    },
    true,
  )
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, headers: Record<string, string>) =>
    api.inject({ method: 'POST', url, payload, headers })
  const h = {
    cookie: String(
      (await post('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') }, {}))
        .headers['set-cookie'],
    ).split(';')[0],
  }
  const back = async (start: { url: string }) =>
    api.inject({
      url:
        '/oauth/google/callback?code=example&state=' + new URL(start.url).searchParams.get('state'),
      headers: h,
    })
  const scope = 'https://www.googleapis.com/auth/calendar.events'
  const first = await back(
    (
      await post(
        '/admin/oauth/google',
        { client_id: 'example-id', client_secret: 'example-secret', scope, label: 'Calendar' },
        h,
      )
    ).json(),
  )
  // Google's return lands on Connections, naming the new connection.
  const workspace = async () => (await api.inject({ url: '/admin/workspace', headers: h })).json()
  const c = (await workspace()).connections[0].id
  assert.equal(first.statusCode, 302)
  assert.equal(first.headers.location, 'http://localhost:3000/vault/' + c + '?connected=' + c)
  const grant = (
    await post(
      '/admin/grants',
      {
        label: 'Calendar agent',
        connection_id: c,
        operations: ['google.calendar.events.list'],
        hours: 1,
      },
      h,
    )
  ).json()
  const revision = async () =>
    (
      await api.inject({
        url: '/v1/connections',
        headers: {
          'openpassword-protocol-version': '1',
          'openpassword-capabilities': 'expected-binding',
          authorization: 'Bearer ' + grant.access_token,
        },
      })
    ).json()[0].connection_revision
  const before = await revision()

  // Same account: the same connection, the agent access still on it, a new revision.
  const again = (await post('/admin/connections/' + c + '/oauth-reconnect', {}, h)).json()
  assert.match(new URL(again.url).searchParams.get('scope')!, /calendar\.events/)
  const reconnected = await back(again)
  assert.equal(reconnected.statusCode, 302)
  assert.equal(reconnected.headers.location, 'http://localhost:3000/vault/' + c + '?reconnected=' + c)
  const after = await workspace()
  assert.deepEqual(
    after.connections.map((x: { id: string }) => x.id),
    [c],
  )
  assert.ok(
    after.grants.some((g: { id: string; active: number }) => g.id === grant.device_id && g.active),
  )
  assert.equal(Number(await revision()), Number(before) + 1)
  assert.equal(issued, 2)

  // Another Google account is refused and changes nothing.
  email = 'someone-else@example.com'
  const wrong = await back(
    (await post('/admin/connections/' + c + '/oauth-reconnect', {}, h)).json(),
  )
  assert.equal(wrong.statusCode, 302)
  assert.equal(
    wrong.headers.location,
    'http://localhost:3000/vault/' + c + '?other_account=' +
      c +
      '&signed_in_as=' +
      encodeURIComponent('someone-else@example.com'),
  )
  assert.equal(Number(await revision()), Number(before) + 1)
  assert.equal((await workspace()).connections.length, 1)

  // A sign-in that comes back after the credential has changed again does not overwrite the newer one.
  email = 'person@example.com'
  const reconnect = async () =>
    (await post('/admin/connections/' + c + '/oauth-reconnect', {}, h)).json()
  const slow = await reconnect()
  assert.equal((await back(await reconnect())).statusCode, 302)
  const late = await back(slow)
  assert.equal(late.statusCode, 409, late.body)
  assert.equal(Number(await revision()), Number(before) + 2)
})

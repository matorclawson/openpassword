import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { authenticator } from './authenticator.ts'

// A connection's manager changes what it may reach without adding it again. Synthetic data only.
const op = 'youtube.playlist_items.insert'
const insert = (playlistId: string) => ({
  part: 'snippet',
  snippet: { playlistId, resourceId: { kind: 'youtube#video', videoId: 'abcdefghijk' } },
})

async function broker(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'op-resources-'))
  const calls: string[] = []
  const api = service(dir, undefined, async (u) => {
    const url = new URL(String(u))
    calls.push(url.pathname)
    if (url.pathname.endsWith('/playlists'))
      return Response.json({ items: [{ status: { privacyStatus: 'private' } }] })
    return Response.json({ id: 'item-1' })
  })
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(async () => {
    db.close()
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const send = (url: string, payload?: object, headers: Record<string, string> = {}) =>
    api.inject({ method: payload ? 'POST' : 'GET', url, payload, headers })
  const login = await send('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') })
  const owner = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  async function connect(provider: string, secret: string, resources: string[]) {
    const made = await send(
      '/admin/connections',
      { provider, label: 'Example ' + provider, external_identity: 'example', secret, resources },
      owner,
    )
    assert.equal(made.statusCode, 200, made.body)
    return String(made.json().connection_id)
  }
  const channel = await connect('google_workspace', 'test-secret', ['playlist:PLfirst0001'])
  const g = (
    await send('/admin/grants', { label: 'Editor', connection_id: channel, operations: [op], hours: 1 }, owner)
  ).json()
  const agent = { 'openpassword-protocol-version': '1', authorization: 'Bearer ' + g.access_token }
  const invoke = (args: object, key: string) =>
    send(
      '/v1/operations/' + op + ':invoke',
      { connection_id: channel, operation_id: op, arguments: args, idempotency_key: key },
      agent,
    )
  // Once the owner has a passkey, every console write asks for it.
  const key = authenticator()
  const enrol = () =>
    db.prepare('INSERT INTO passkeys VALUES(?,?,?,?,?,?)').run(key.id, 'owner', 'handle', key.cose, 0, 'fixture')
  async function withPasskey(url: string, payload: object) {
    const asked = await send(url, payload, owner)
    if (asked.statusCode !== 428) return asked
    const { id, options } = asked.json().approval
    const proof = await send('/profile/passkeys/approve', { id, response: key.assert(options.challenge) }, owner)
    assert.equal(proof.statusCode, 200, proof.body)
    return send(url, payload, { ...owner, 'openpassword-approval': String(proof.json().proof) })
  }
  const edit = (connection: string, resources: string[]) =>
    withPasskey('/admin/connections/' + connection + '/resources', { resources })
  const workspace = async () => (await send('/admin/workspace', undefined, owner)).json()
  const revision = (connection: string) =>
    Number(db.prepare('SELECT revision FROM connections WHERE id=?').get(connection)!.revision)
  return { db, send, owner, calls, channel, g, invoke, enrol, withPasskey, edit, workspace, revision, connect }
}

test('the list is changed with a passkey, grants stay, and the new list is used', async (t) => {
  const b = await broker(t)
  // Without a passkey on the profile, there is nothing to approve the change with.
  const none = await b.send('/admin/connections/' + b.channel + '/resources', { resources: [] }, b.owner)
  assert.equal(none.statusCode, 403, none.body)
  b.enrol()
  const asked = await b.send('/admin/connections/' + b.channel + '/resources', { resources: [] }, b.owner)
  assert.equal(asked.statusCode, 428, asked.body)
  const before = b.revision(b.channel)
  assert.equal((await b.invoke(insert('PLsecond002'), 'unlisted')).statusCode, 403)
  const done = await b.edit(b.channel, ['playlist:PLfirst0001', 'playlist:PLsecond002'])
  assert.equal(done.statusCode, 200, done.body)
  assert.equal(done.json().changed, true)
  assert.equal(b.revision(b.channel), before + 1)
  const view = await b.workspace()
  assert.deepEqual(view.connections.find((c: { id: string }) => c.id === b.channel).resources, [
    'playlist:PLfirst0001',
    'playlist:PLsecond002',
  ])
  // Activity says how many changed, not what.
  const event = view.events.find((e: { action: string }) => e.action.startsWith('Connection resources changed'))
  assert.equal(event.action, 'Connection resources changed · 1 added, 0 removed')
  // The agent's access is unchanged, and the newly listed playlist can be asked for.
  assert.equal(view.grants.find((g: { id: string }) => g.id === b.g.grant_id)?.active ?? 1, 1)
  const first = (await b.invoke(insert('PLsecond002'), 'listed-now')).json()
  assert.equal(first.status, 'approval_required', JSON.stringify(first))
  // The same list again changes nothing, not even the revision.
  const same = await b.edit(b.channel, ['playlist:PLfirst0001', 'playlist:PLsecond002'])
  assert.equal(same.json().changed, false)
  assert.equal(b.revision(b.channel), before + 1)
})

test('a request waiting from before the change cannot be approved, says why, and can be denied', async (t) => {
  const b = await broker(t)
  b.enrol()
  const waiting = (await b.invoke(insert('PLfirst0001'), 'before')).json()
  assert.equal(waiting.status, 'approval_required')
  let listed = (await b.workspace()).approvals.find((a: { id: string }) => a.id === waiting.execution_id)
  assert.equal(listed.connection_changed, false)
  assert.equal((await b.edit(b.channel, ['playlist:PLfirst0001', 'playlist:PLother0003'])).statusCode, 200)
  listed = (await b.workspace()).approvals.find((a: { id: string }) => a.id === waiting.execution_id)
  assert.equal(listed.connection_changed, true)
  const approve = await b.withPasskey('/admin/approvals/' + waiting.execution_id, { approve: true })
  assert.equal(approve.statusCode, 409, approve.body)
  assert.match(approve.json().detail, /changed after this was asked for/)
  assert.deepEqual(b.calls, [])
  const deny = await b.withPasskey('/admin/approvals/' + waiting.execution_id, { approve: false })
  assert.equal(deny.statusCode, 200, deny.body)
  // Asked again, the request is new and binds the new list.
  const again = (await b.invoke(insert('PLfirst0001'), 'after')).json()
  assert.equal(again.status, 'approval_required')
  assert.equal((await b.withPasskey('/admin/approvals/' + again.execution_id, { approve: true })).statusCode, 200)
  assert.equal((await b.invoke(insert('PLfirst0001'), 'after')).json().status, 'confirmed')
})

test('a key rotation follows the same rule', async (t) => {
  const b = await broker(t)
  const waiting = (await b.invoke(insert('PLfirst0001'), 'before-rotation')).json()
  assert.equal((await b.send('/admin/connections/' + b.channel + '/rotate', { secret: 'new-secret' }, b.owner)).statusCode, 200)
  const approve = await b.send('/admin/approvals/' + waiting.execution_id, { approve: true }, b.owner)
  assert.equal(approve.statusCode, 409, approve.body)
})

test('a list is checked for its service before anything is stored', async (t) => {
  const b = await broker(t)
  const sender = 'whatsapp:+12025550100',
    template = 'template:HX' + '0'.repeat(31) + '1=Reminder'
  const twilio = await b.connect('twilio', 'AC' + '0'.repeat(32) + ':synthetic-token', [sender])
  const telegram = await b.connect('telegram', '123456:synthetic-token', ['-100123'])
  b.enrol()
  for (const [connection, resources, words] of [
    [twilio, [template], /exactly one WhatsApp sender/],
    [twilio, [sender, 'whatsapp:+12025550101', template], /exactly one WhatsApp sender/],
    [twilio, [sender, 'template:HX' + 'A'.repeat(32)], /Not a sender or a template/],
    [twilio, [sender, 'template:HX' + '0'.repeat(32) + '=hidden‮'], /Not a sender or a template/],
    [telegram, ['@channel'], /Not a Telegram chat ID/],
    [b.channel, ['playlist:PLfirst0001', 'playlist:PLfirst0001'], /listed twice/],
  ] as [string, string[], RegExp][]) {
    const before = b.revision(connection)
    const refused = await b.edit(connection, resources)
    assert.equal(refused.statusCode, 422, refused.body)
    assert.match(refused.json().detail, words)
    assert.equal(b.revision(connection), before)
  }
  assert.equal((await b.edit(twilio, [sender, template])).statusCode, 200)
  assert.equal((await b.edit(telegram, ['-100123', '42'])).statusCode, 200)
})

test('only whoever manages the connection changes it', async (t) => {
  const b = await broker(t)
  const made = (await b.send('/admin/members', { label: 'Example editor', role: 'editor' }, b.owner)).json()
  const login = await b.send('/admin/login', { token: made.token })
  const editor = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const refused = await b.send('/admin/connections/' + b.channel + '/resources', { resources: [] }, editor)
  assert.equal(refused.statusCode, 403, refused.body)
  b.enrol()
  const strict = await b.withPasskey('/admin/connections/' + b.channel + '/resources', { resources: [], extra: 1 })
  assert.equal(strict.statusCode, 422, strict.body)
})

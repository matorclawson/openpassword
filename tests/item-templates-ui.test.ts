import test from 'node:test'
import { quickGrants } from '../app/item-access-names.ts'
import assert from 'node:assert/strict'
import { categories } from '../server/item-fields.ts'
import { itemBody, revealedSecrets, templates } from '../app/item-templates.ts'

test('every template is a category the server knows, with exactly one primary secret', () => {
  for (const t of templates) {
    assert.ok((categories as readonly string[]).includes(t.category), t.category)
    assert.equal(t.fields.filter((f) => f.primary).length, 1, t.category)
    assert.ok(t.fields.find((f) => f.primary)!.secret, t.category + ': the primary field is secret')
    assert.ok(t.fields.filter((f) => f.account).length <= 1)
  }
  assert.equal(new Set(templates.map((t) => t.category)).size, templates.length)
  // The ones the Operator named.
  for (const c of ['card', 'bank_account', 'api_credentials', 'login', 'ssh_key', 'database', 'server', 'secure_note', 'release_signing_key', 'document'])
    assert.ok(templates.some((t) => t.category === c), c)
})

test('the form becomes the body the server takes: the primary secret as value, the account line, other fields and tags', () => {
  const api = templates.find((t) => t.category === 'api_credentials')!
  const form = new FormData()
  form.set('title', ' deepgram ')
  form.set('tags', 'voice, prod ,')
  api.fields.forEach((f, i) => form.set('value:' + i, { 'key name': 'ci', credential: 'sk-1', hostname: 'api.deepgram.com', 'env var name': 'DEEPGRAM_API_KEY' }[f.label] ?? ''))
  form.set('extra_label:0', 'region')
  form.set('extra_value:0', 'eu')
  form.set('extra_label:1', 'webhook secret')
  form.set('extra_value:1', 'whsec')
  form.set('extra_secret:1', 'on')
  form.set('extra_label:2', 'empty')
  assert.deepEqual(itemBody(api, form), {
    title: 'deepgram',
    username: 'api.deepgram.com',
    value: 'sk-1',
    category: 'api_credentials',
    tags: ['voice', 'prod'],
    fields: [
      { label: 'key name', value: 'ci', secret: false },
      { label: 'hostname', value: 'api.deepgram.com', secret: false },
      { label: 'env var name', value: 'DEEPGRAM_API_KEY', secret: false },
      { label: 'region', value: 'eu', secret: false },
      { label: 'webhook secret', value: 'whsec', secret: true },
    ],
  })
  // A note has only its text, and nothing else is sent.
  const note = templates.find((t) => t.category === 'secure_note')!
  const only = new FormData()
  only.set('title', 'n')
  only.set('value:0', 'text\nwith lines')
  assert.deepEqual(itemBody(note, only), { title: 'n', username: '', value: 'text\nwith lines', category: 'secure_note' })
})

test('a revealed secret is matched by its place, so repeated labels keep their own values', () => {
  const opened = [
    { label: 'token', value: 'public-id', secret: false },
    { label: 'token', value: 'first', secret: true },
    { label: 'token', value: 'second', secret: true },
  ]
  assert.deepEqual(revealedSecrets(['token', 'token'], opened)?.map((f) => f.value), ['first', 'second'])
  // What no longer lines up with the labels on the page is not shown at all.
  assert.equal(revealedSecrets(['token'], opened), undefined)
  assert.equal(revealedSecrets(['token', 'other'], opened), undefined)
})

test('one click is offered to agents approved before, under their current key, with no rule for the item or the name', () => {
  const asked = (id: string, agent: string, state = 'approved', key = 'f' + agent, expires_at: string | null = 't') => ({
    id,
    state,
    expires_at,
    host_connected: true,
    agent,
    key_fingerprint: key,
    host: { id: 'h1' },
  })
  const rule = (item: string, name: string, agent: string) => ({
    item: { id: item },
    name,
    agent,
    key_fingerprint: 'f' + agent,
    host: { id: 'h1' },
  })
  // b has this item already; c uses the name for another item.
  const rules = [rule('item', 'x', 'b'), rule('other', 'my-key', 'c')]
  const ids = (requests: ReturnType<typeof asked>[], category?: string) =>
    quickGrants(requests, rules, 'item', 'my-key', category).map((r) => r.id)
  assert.deepEqual(ids([asked('1', 'a'), asked('3', 'b'), asked('4', 'c'), asked('2', 'd')]), ['1', '2'])
  // A lease that ran out still counts; an unanswered request says nothing.
  assert.deepEqual(ids([asked('0', 'a', 'waiting', 'fa', null), asked('1', 'a', 'expired')]), ['1'])
  assert.deepEqual(ids([asked('1', 'a', 'expired', 'fa', null)]), [])
  // Revoked (also a removed computer) and denied are not offered, whatever came before.
  for (const state of ['revoked', 'denied']) assert.deepEqual(ids([asked('1', 'a', state), asked('2', 'a')]), [], state)
  // After a new key, the old one is never offered, approved or not.
  assert.deepEqual(ids([asked('5', 'a', 'waiting', 'new', null), asked('1', 'a')]), [])
  assert.deepEqual(ids([asked('6', 'a', 'approved', 'new'), asked('1', 'a')]), ['6'])
  assert.deepEqual(ids([asked('1', 'a')], 'release_signing_key'), [])
  // A removed computer's lapsed approval is not offered and takes none of the three places.
  const gone = { ...asked('9', 'z', 'expired'), host_connected: false }
  assert.deepEqual(ids([gone, asked('1', 'a'), asked('2', 'd'), asked('3', 'e')]), ['1', '2', '3'])
})

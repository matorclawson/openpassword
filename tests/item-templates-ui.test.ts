import test from 'node:test'
import assert from 'node:assert/strict'
import { categories } from '../server/item-fields.ts'
import { itemBody, templates } from '../app/item-templates.ts'

test('every template is a category the server knows, with exactly one primary secret', () => {
  for (const t of templates) {
    assert.ok((categories as readonly string[]).includes(t.category), t.category)
    assert.equal(t.fields.filter((f) => f.primary).length, 1, t.category)
    assert.ok(t.fields.find((f) => f.primary)!.secret, t.category + ': the primary field is secret')
    assert.ok(t.fields.filter((f) => f.account).length <= 1)
  }
  assert.equal(new Set(templates.map((t) => t.category)).size, templates.length)
  // The ones the Operator named.
  for (const c of ['api_credentials', 'login', 'ssh_key', 'database', 'server', 'secure_note', 'release_signing_key', 'document'])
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

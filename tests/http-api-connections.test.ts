import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import Fastify from 'fastify'
import { httpApis } from '../server/http-api.ts'
import { decide, rulePath, type Rule } from '../server/http-api-rules.ts'

const rules: Rule[] = [
  { method: 'GET', path: '/v1/**', mode: 'allow' },
  { method: 'GET', path: '/v1/tokens/*', mode: 'ask' },
  { method: 'POST', path: '/v1/servers/*/reboot', mode: 'ask' },
]

test('only a listed call passes, and a question wins over a broad allow', () => {
  assert.equal(decide(rules, 'GET', '/v1/servers'), 'allow')
  assert.equal(decide(rules, 'GET', '/v1/servers/7/'), 'allow')
  assert.equal(decide(rules, 'GET', '/v1/tokens/abc'), 'ask')
  assert.equal(decide(rules, 'POST', '/v1/servers/7/reboot'), 'ask')
  for (const [method, path] of [
    ['DELETE', '/v1/servers'],
    ['get', '/v1/servers'],
    ['GET', '/v1'],
    ['GET', '/v1/'],
    ['GET', '/v2/servers'],
    ['POST', '/v1/servers/7/8/reboot'],
  ])
    assert.equal(decide(rules, method, path), 'refuse', method + ' ' + path)
})

test('another spelling of a path never gets an easier decision', () => {
  for (const path of ['/v1/tokens/abc/', '/v1/Tokens/abc', '/v1/TOKENS/ABC'])
    assert.equal(decide(rules, 'GET', path), 'ask', path)
  for (const path of ['/v1/%74okens/abc', '/v1/tokens%2Fabc', '/v1/a%3Ab', '/v1/a%2a', '/v1/%00', '/v1/a%09b', '/v1/a%c3%a9'])
    assert.equal(decide(rules, 'GET', path), 'refuse', path)
  // What cannot be written as itself is still escaped, in capitals.
  assert.equal(decide(rules, 'GET', '/v1/a%20b/%C3%A9'), 'allow')
  assert.equal(decide(rules, 'GET', '/V1/servers'), 'refuse')
})

test('a path a server could read as another one is refused', () => {
  for (const path of [
    'v1/x',
    '//v1/x',
    '/v1//x',
    '/v1/../admin',
    '/v1/./x',
    '/v1/%2e%2e/admin',
    '/v1/a%2Fb',
    '/v1/a%5cb',
    '/v1/%252e%252e',
    '/v1/x;y',
    '/v1/a\\b',
    '/v1/x?y=1',
    '/v1/x#y',
    '/v1/%',
    '/v1/a b',
  ])
    assert.equal(decide(rules, 'GET', path), 'refuse', path)
  assert.equal(rulePath('/v1/**/x'), false)
  assert.equal(rulePath('/v1/a*'), false)
})

test('the owner connects, changes and removes an API, and the secret is never given back', async (t) => {
  const api = Fastify(),
    db = new DatabaseSync(':memory:'),
    events: string[] = []
  t.after(() => api.close())
  let role = 'owner',
    tenant = 'team'
  httpApis(api, db, {
    session: () => ({ tenant, role }),
    seal: (value) => 'sealed:' + Buffer.from(String(value)).toString('base64'),
    event: (_tenant, action) => void events.push(action),
    tx: (f) => f(),
  })
  const send = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) => api.inject({ method, url, payload })
  const good = { label: 'Cloud', origin: 'https://api.example.com', auth: { type: 'bearer' }, secret: 'tok-123', rules }
  for (const bad of [
    { origin: 'http://api.example.com' },
    { origin: 'https://api.example.com/v1' },
    { origin: 'https://user@api.example.com' },
    { origin: 'https://10.0.0.1' },
    { origin: 'https://[::1]' },
    { secret: 'a\r\nX: y' },
    { auth: { type: 'header', name: 'Host' } },
    { rules: [{ method: 'GET', path: '/../x', mode: 'allow' }] },
  ])
    assert.notEqual((await send('POST', '/admin/apis', { ...good, ...bad })).statusCode, 200, JSON.stringify(bad))
  const { id } = (await send('POST', '/admin/apis', good)).json()
  const listed = await send('GET', '/admin/apis')
  assert.equal(listed.json().apis[0].origin, good.origin)
  assert.doesNotMatch(listed.body, /tok-123|sealed:/)
  assert.notEqual((await send('POST', '/admin/apis/' + id, { origin: 'https://evil.example.com' })).statusCode, 200)
  assert.equal((await send('POST', '/admin/apis/' + id, { rules: [] })).statusCode, 200)
  tenant = 'other'
  assert.equal((await send('DELETE', '/admin/apis/' + id)).statusCode, 404)
  tenant = 'team'
  role = 'editor'
  assert.equal((await send('GET', '/admin/apis')).statusCode, 403)
  role = 'owner'
  assert.equal((await send('DELETE', '/admin/apis/' + id)).statusCode, 200)
  assert.deepEqual(events, ['HTTP API connected', 'HTTP API changed', 'HTTP API removed'])
})

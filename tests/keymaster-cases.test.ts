import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import Fastify from 'fastify'
import { keymaster } from '../server/keymaster.ts'

type Fill =
  | { path: (string | number)[]; char: string; count: number }
  | { path: (string | number)[]; base64_of: string; bytes: number }
type Case = {
  name: string
  paused?: boolean
  request: {
    method: 'GET' | 'POST'
    path: string
    headers: Record<string, string>
    text?: string
    json?: unknown
    fill?: Fill[]
  }
  expect: { status: number; body: unknown }
}
const { cases } = JSON.parse(
  readFileSync(new URL('../contracts/v1/github-admission.json', import.meta.url), 'utf8'),
) as { cases: Case[] }

// What a case sends: its text, or its JSON with the filled values put in, serialized without white space.
function body(request: Case['request']) {
  if (request.text !== undefined) return request.text
  if (request.json === undefined) return undefined
  const value = structuredClone(request.json) as Record<string, unknown>
  for (const fill of request.fill ?? []) {
    const last = fill.path[fill.path.length - 1]
    const holder = fill.path
      .slice(0, -1)
      .reduce<any>((inner, step) => inner[step], value)
    holder[last] =
      'char' in fill
        ? fill.char.repeat(fill.count)
        : Buffer.alloc(fill.bytes, fill.base64_of).toString('base64')
  }
  return JSON.stringify(value)
}

test('the GitHub door admission cases hold against the server code', async (t) => {
  assert.ok(cases.length >= 70)
  assert.equal(new Set(cases.map((c) => c.name)).size, cases.length)
  const api = Fastify()
  let paused = false
  // The cases are those of an authenticated caller; authentication itself is the broker's and is not part of them.
  keymaster(
    api,
    () => ({ tenant: 'test' }),
    () => paused,
  )
  t.after(() => api.close())
  for (const c of cases) {
    paused = c.paused === true
    const payload = body(c.request)
    const response = await api.inject({
      method: c.request.method,
      url: c.request.path,
      headers: {
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
        ...c.request.headers,
      },
      payload,
    })
    assert.equal(response.statusCode, c.expect.status, c.name)
    assert.deepEqual(response.json(), c.expect.body, c.name)
  }
})

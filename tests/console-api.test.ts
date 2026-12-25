import test from 'node:test'
import assert from 'node:assert/strict'
import { request, unreachable } from '../app/console/api.ts'

const page = () => new Response('<html>502</html>', { status: 502, headers: { 'Content-Type': 'text/html' } })
const json = (body: unknown) => Response.json(body)

function serve(t: import('node:test').TestContext, answers: (() => Response)[]) {
  const sent: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    sent.push(init.method + ' ' + url)
    return answers[Math.min(sent.length, answers.length) - 1]()
  })
  return sent
}

test('a read waits out a restarting proxy', async (t) => {
  const sent = serve(t, [page, () => json({ running: '0.5.14' })])
  assert.deepEqual(await request('admin/updates'), { running: '0.5.14' })
  assert.equal(sent.length, 2)
})

test('an error page is said in plain words, and a change without a key is sent once', async (t) => {
  const sent = serve(t, [page])
  await assert.rejects(request('admin/login', { token: 'x' }), { message: unreachable, status: 502, away: true })
  assert.equal(sent.length, 1)
})

test('an answer that is not JSON and not a gateway error is not mistaken for a restart', async (t) => {
  serve(t, [() => new Response('<html>portal</html>', { status: 200 })])
  await assert.rejects(request('admin/updates'), { message: 'The server answered in an unexpected form.', away: false })
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import Fastify from 'fastify'
import { activityFeed, type Waiting } from '../server/activity-feed.ts'

test('the position moves when the list becomes truncated, though the items shown are the same', async (t) => {
  const api = Fastify(),
    db = new DatabaseSync(':memory:')
  t.after(() => api.close())
  let count = 500
  activityFeed(api, db, {
    owner: () => 'team',
    event: () => {},
    tx: (f) => f(),
    waiting: () => ({ list: Array.from({ length: count }, (_, n): Waiting => ({ kind: 'approval', key: [n], title: 'agent asks', at: n })), truncated: false }),
  })
  const read = async () => (await api.inject({ method: 'GET', url: '/activity' })).json()
  const full = await read()
  assert.deepEqual([full.open.length, full.truncated], [500, false])
  count = 501
  const over = await read()
  assert.deepEqual([over.open.length, over.truncated], [500, true])
  assert.deepEqual(over.open, full.open)
  assert.ok(over.watermark > full.watermark)
})

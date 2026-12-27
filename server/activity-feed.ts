// zeo.activity/v1: what waits for the owner, as one read-only list for a notification client. It names the agent and
// the service and nothing else: no arguments, previews, item names or amounts.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance, FastifyRequest } from 'fastify'

export type Waiting = {
  kind: 'approval' | 'budget'
  // What names this request for as long as it waits.
  key: (string | number)[]
  title: string
  at: number
}
type Deps = {
  // The owner's console session, for a reader with no token.
  owner: (r: FastifyRequest) => string
  event: (tenant: string, action: string, subject: string) => void
  tx: <T>(f: () => T) => T
  // Everything that waits for the workspace's owner, as Approvals lists it.
  waiting: (tenant: string) => { list: Waiting[]; truncated: boolean }
}

const MOST = 500
const hash = (value: string) => createHash('sha256').update(value).digest('base64url')
// At most 200 bytes of plain text.
function short(text: string) {
  let out = text.replace(/\p{Cc}+/gu, ' ')
  while (Buffer.byteLength(out) > 200) out = out.slice(0, -1)
  return out.toWellFormed()
}

export function activityFeed(api: FastifyInstance, db: DatabaseSync, deps: Deps) {
  db.exec(`CREATE TABLE IF NOT EXISTS activity_source(id INTEGER PRIMARY KEY CHECK(id=1),source TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS activity_tokens(tenant TEXT PRIMARY KEY,digest TEXT NOT NULL UNIQUE,created INTEGER NOT NULL)`)
  db.prepare('INSERT OR IGNORE INTO activity_source VALUES(1,?)').run(randomUUID())
  const source = String(db.prepare('SELECT source FROM activity_source').get()!.source)
  // New with every start, so a reader never holds a restored vault to a position it reached before the restore.
  const epoch = randomUUID()
  const marks = new Map<string, { digest: string; seq: number }>()

  function reader(r: FastifyRequest) {
    const bearer = r.headers.authorization
    if (bearer === undefined) return deps.owner(r)
    const token = /^Bearer (opaf_[A-Za-z0-9_-]{43})$/.exec(bearer)?.[1]
    const row = token ? db.prepare('SELECT tenant FROM activity_tokens WHERE digest=?').get(hash(token)) : undefined
    if (!row) throw Object.assign(Error('This activity token is not valid'), { statusCode: 401 })
    return String(row.tenant)
  }

  api.get('/activity', async (r) => {
    const tenant = reader(r)
    const { list, truncated } = deps.waiting(tenant)
    const all = list
      .map((w) => {
        const id = hash(JSON.stringify([w.kind, ...w.key])).slice(0, 32)
        return {
          id,
          kind: w.kind,
          severity: 'action_required' as const,
          state: 'open' as const,
          occurred_at: new Date(w.at).toISOString(),
          title: short(w.title),
          item_ref: id,
        }
      })
      .sort((a, b) => a.occurred_at.localeCompare(b.occurred_at) || a.id.localeCompare(b.id))
    const open = all.slice(0, MOST),
      cut = truncated || all.length > MOST
    // The position moves when what is stated changes, and never back within an epoch.
    const digest = hash(JSON.stringify([cut, open]))
    let mark = marks.get(tenant)
    if (mark?.digest !== digest) marks.set(tenant, (mark = { digest, seq: Math.max((mark?.seq ?? 0) + 1, Date.now()) }))
    return { schema: 'zeo.activity/v1', source, account: tenant, epoch, watermark: mark.seq, truncated: cut, open }
  })

  // One token for each workspace. It reads this list and nothing else; a new one replaces the old.
  api.post('/admin/activity-token', async (r) => {
    const tenant = deps.owner(r),
      token = 'opaf_' + randomBytes(32).toString('base64url')
    deps.tx(() => {
      db.prepare('INSERT OR REPLACE INTO activity_tokens VALUES(?,?,?)').run(tenant, hash(token), Date.now())
      deps.event(tenant, 'Activity feed token created', tenant)
    })
    return { token }
  })
  api.delete('/admin/activity-token', async (r) => {
    const tenant = deps.owner(r)
    deps.tx(() => {
      if (db.prepare('DELETE FROM activity_tokens WHERE tenant=?').run(tenant).changes) deps.event(tenant, 'Activity feed token revoked', tenant)
    })
    return { ok: true }
  })

  return {
    created: (tenant: string) => (db.prepare('SELECT created FROM activity_tokens WHERE tenant=?').get(tenant)?.created as number | undefined) ?? null,
  }
}

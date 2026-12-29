// HTTP APIs the owner connects: the origin a secret may go to, how it is attached, and which calls are allowed. The
// secret is sealed and no route here gives it back.
import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { Refusal } from './refusal.ts'
import { methods, rulePath } from './http-api-rules.ts'

type Deps = {
  session: (r: FastifyRequest) => { tenant: string; role: string }
  seal: (value: unknown, context: string) => string
  event: (tenant: string, action: string, subject: string) => void
  tx: <T>(f: () => T) => T
}

const origin = z
  .string()
  .max(300)
  .refine((value) => {
    let url: URL
    try {
      url = new URL(value)
    } catch {
      return false
    }
    // A name, not an address, and nothing after it: the certificate then says which server got the secret.
    return url.protocol === 'https:' && url.origin === value && !isIP(url.hostname) && !url.hostname.startsWith('[')
  }, 'Give the API as https://host, with no path')
const auth = z.discriminatedUnion('type', [
  z.object({ type: z.literal('bearer') }).strict(),
  z.object({ type: z.literal('basic'), username: z.string().max(200).regex(/^[^:\x00-\x1f]*$/) }).strict(),
  z
    .object({
      type: z.literal('header'),
      name: z
        .string()
        .max(100)
        .regex(/^[A-Za-z0-9-]+$/)
        .refine((name) => !/^(host|content-length|content-type|accept|accept-encoding|transfer-encoding|connection|cookie|upgrade)$/i.test(name), 'That header cannot carry a secret'),
    })
    .strict(),
])
// Printable characters only, so a secret cannot start a second header.
const secret = z.string().min(1).max(8000).regex(/^[\x21-\x7e]+$/, 'A secret is printable characters without spaces')
const rules = z
  .array(
    z
      .object({
        method: z.enum(methods),
        path: z.string().max(500).refine(rulePath, 'Give a plain path; * is one segment and a final ** the rest'),
        mode: z.enum(['allow', 'ask']),
      })
      .strict(),
  )
  .max(200)
const label = z.string().trim().min(1).max(200)

export function httpApis(api: FastifyInstance, db: DatabaseSync, deps: Deps) {
  const { session, seal, event, tx } = deps
  db.exec(
    'CREATE TABLE IF NOT EXISTS http_apis(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,label TEXT NOT NULL,origin TEXT NOT NULL,auth TEXT NOT NULL,secret TEXT NOT NULL,rules TEXT NOT NULL,revision INTEGER NOT NULL,created INTEGER NOT NULL)',
  )
  // Which agent access may call which API; server/http-api-calls.ts reads it.
  db.exec('CREATE TABLE IF NOT EXISTS http_api_grants(grant_id TEXT NOT NULL,api TEXT NOT NULL,PRIMARY KEY(grant_id,api))')
  const owner = (r: FastifyRequest) => {
    const s = session(r)
    if (s.role !== 'owner') throw new Refusal(403, 'Only the owner manages HTTP APIs')
    return s.tenant
  }
  const mine = (tenant: string, r: FastifyRequest) => {
    const id = (r.params as { id: string }).id
    const row = db.prepare('SELECT id FROM http_apis WHERE tenant=? AND id=?').get(tenant, id)
    if (!row) throw new Refusal(404, 'HTTP API unavailable')
    return id
  }

  api.get('/admin/apis', async (r) => ({
    apis: db
      .prepare('SELECT id,label,origin,auth,rules,created FROM http_apis WHERE tenant=? ORDER BY created')
      .all(owner(r))
      .map((row) => ({
        ...row,
        auth: JSON.parse(String(row.auth)),
        rules: JSON.parse(String(row.rules)),
        grant_ids: db.prepare('SELECT grant_id FROM http_api_grants WHERE api=?').all(String(row.id)).map((g) => g.grant_id),
      })),
  }))

  api.post('/admin/apis', async (r) => {
    const tenant = owner(r)
    const b = z.object({ label, origin, auth, secret, rules }).strict().parse(r.body)
    const id = 'api_' + randomUUID()
    tx(() => {
      db.prepare('INSERT INTO http_apis VALUES(?,?,?,?,?,?,?,1,?)').run(
        id, tenant, b.label, b.origin, JSON.stringify(b.auth), seal(b.secret, id), JSON.stringify(b.rules), Date.now(),
      )
      event(tenant, 'HTTP API connected', id)
    })
    return { id }
  })

  // The origin and the way the secret is attached are fixed: a secret never moves to another server by an edit.
  api.post('/admin/apis/:id', async (r) => {
    const tenant = owner(r),
      id = mine(tenant, r)
    const b = z.object({ label: label.optional(), secret: secret.optional(), rules: rules.optional() }).strict().parse(r.body)
    tx(() => {
      if (b.label !== undefined) db.prepare('UPDATE http_apis SET label=?,revision=revision+1 WHERE id=?').run(b.label, id)
      if (b.secret !== undefined) db.prepare('UPDATE http_apis SET secret=?,revision=revision+1 WHERE id=?').run(seal(b.secret, id), id)
      if (b.rules !== undefined) db.prepare('UPDATE http_apis SET rules=?,revision=revision+1 WHERE id=?').run(JSON.stringify(b.rules), id)
      event(tenant, 'HTTP API changed', id)
    })
    return { ok: true }
  })

  api.delete('/admin/apis/:id', async (r) => {
    const tenant = owner(r),
      id = mine(tenant, r)
    tx(() => {
      db.prepare('DELETE FROM http_apis WHERE id=?').run(id)
      // Access to a removed API, and what waits to be sent to it, go with it.
      db.prepare('DELETE FROM http_api_grants WHERE api=?').run(id)
      event(tenant, 'HTTP API removed', id)
    })
    return { ok: true }
  })
}

// Moving a connection to another workspace, with the agent access that uses it, its incoming webhooks and the computers
// that access is bound to. A connection's secret is sealed with the connection's id, not its workspace, so a move is a
// change of rows: nothing is re-encrypted, no account is asked to consent again, and no token changes.
//
// What does not move: finished work stays as history in the old workspace, and so does its activity; the target
// workspace's own stop switches apply from the move on. What stops a move: a personal connection (it belongs to a
// person of the old workspace), work on it that has not finished, a linked vault item (vault items stay in their
// workspace), agent access a member issued (members belong to one workspace), and agent access bound to a computer
// with no named counterpart in the target workspace. One computer serves one workspace; a computer that serves several
// is enrolled once in each, and the move names the pair.
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { Refusal } from './refusal.ts'

type Row = Record<string, any>
type Principal = { tenant: string; role: string; member?: string | null }

// Each reason a move is refused, by a code the console and the plan file can name.
const blockers = {
  personal_connection: 'It is a personal connection or shared with chosen people. Make it an organization connection first',
  work_in_progress: 'Work on it has not finished. Wait for it, or end it',
  staged_files: 'Files staged for it have not expired yet',
  linked_item: 'A vault item is linked to it. Unlink it first; vault items stay in their workspace',
  member_issued_access: 'A member issued agent access to it. The owner issues it again after the move',
  computer_without_counterpart: 'Agent access is bound to a computer with no counterpart named in the target workspace',
} as const
type Blocker = keyof typeof blockers

const uuid = z.string().uuid()
// A connection's id: `con_` and a UUID.
const connectionId = z.string().regex(/^con_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
const workspaceId = z.string().trim().min(1).max(100)
const hostPairs = z.record(uuid, uuid).default({})
const moveInput = z.object({ workspace: workspaceId, hosts: hostPairs }).strict()
const planQuery = z
  .object({
    workspace: workspaceId,
    // `old:new` pairs of computer ids, comma separated, as the plan file writes them.
    hosts: z
      .string()
      .max(4000)
      .default('')
      .transform((v, ctx) => {
        const pairs: Record<string, string> = {}
        for (const part of v.split(',').filter(Boolean)) {
          const [from, to, extra] = part.split(':')
          if (extra !== undefined || !uuid.safeParse(from).success || !uuid.safeParse(to).success) {
            ctx.addIssue({ code: 'custom', message: 'Expected old:new computer id pairs' })
            return z.NEVER
          }
          pairs[from] = to
        }
        return pairs
      }),
  })
  .strict()

export function connectionMove(
  api: FastifyInstance,
  db: DatabaseSync,
  deps: {
    session: (r: FastifyRequest) => Principal
    event: (tenant: string, action: string, id: string) => void
    tx: <T>(fn: () => T) => T
    now?: () => number
  },
) {
  const now = deps.now ?? Date.now
  const get = (sql: string, ...p: (string | number)[]) => db.prepare(sql).get(...p) as Row | undefined
  const all = (sql: string, ...p: (string | number)[]) => db.prepare(sql).all(...p) as Row[]
  const run = (sql: string, ...p: (string | number)[]) => db.prepare(sql).run(...p)

  // Only the console's owner, who owns every workspace, moves between them; a member belongs to one.
  function owner(r: FastifyRequest) {
    const s = deps.session(r)
    if (s.role !== 'owner' || s.member) throw new Refusal(403, 'The owner of both workspaces is required')
    return s
  }

  // What a move would do and what stops it, from the rows as they stand. The move itself recomputes this inside its
  // transaction and acts only on an empty list of blockers.
  function plan(s: Principal, id: string, target: string, hosts: Record<string, string>) {
    const c = get('SELECT id,tenant,provider,label FROM connections WHERE id=? AND tenant=?', id, s.tenant)
    if (!c) throw new Refusal(404, 'Connection unavailable')
    const to = get('SELECT id,label FROM workspaces WHERE id=?', target)
    if (!to) throw new Refusal(404, 'Unknown workspace')
    if (target === s.tenant) throw new Refusal(409, 'The connection is already in that workspace')
    const found: { code: Blocker; detail: string; ids: string[] }[] = []
    const block = (code: Blocker, ids: string[] = []) => found.push({ code, detail: blockers[code], ids })
    const t = now()

    const own = get('SELECT owner,visibility FROM credential_ownership WHERE conn=?', id)
    if (!own || own.owner !== 'org' || own.visibility !== 'organization') block('personal_connection')
    const busy = [
      // An approved write that has not run yet would run after the move, on the approval given here. It counts while
      // the access that may run it is live and the connection is at the revision it was asked for: a later revision
      // refuses it. A batch's approval stays `approved` once decided; batches are asked below.
      ...all(
        `SELECT r.id FROM runs r WHERE r.conn=? AND r.tenant=? AND (r.state IN ('pending','running') OR
          (r.state='approved' AND r.revision=(SELECT c.revision FROM connections c WHERE c.id=r.conn) AND EXISTS(SELECT 1 FROM grants g WHERE g.id=r.actor AND g.active=1 AND g.expires>?)
          AND NOT EXISTS(SELECT 1 FROM batches b WHERE b.approval=r.id)))`,
        id,
        s.tenant,
        t,
      ),
      ...all(
        `SELECT id FROM batches WHERE conn=? AND tenant=? AND (state IN ('pending','approved','running','claimed')
          OR (state='halted' AND reason IN ('ambiguous_halt','rate_exhausted')))`,
        id,
        s.tenant,
      ),
      ...all(
        `SELECT r.execution AS id FROM issue_runs r WHERE r.conn=? AND r.tenant=?
          AND EXISTS(SELECT 1 FROM issue_steps x WHERE x.exec=r.execution AND x.state='claimed')`,
        id,
        s.tenant,
      ),
    ].map((x) => String(x.id))
    if (busy.length) block('work_in_progress', busy)
    const staged = [
      ...all('SELECT id FROM issue_assets WHERE conn=? AND tenant=? AND expires>?', id, s.tenant, t),
      ...all('SELECT id FROM gemini_references WHERE conn=? AND tenant=? AND expires>?', id, s.tenant, t),
    ].map((x) => String(x.id))
    if (staged.length) block('staged_files', staged)
    if (get('SELECT 1 FROM connection_items WHERE conn=?', id)) block('linked_item')

    const access = all(
      `SELECT g.id,g.label,COALESCE(i.profile,'owner') AS issuer,h.host FROM grants g
        LEFT JOIN grant_issuers i ON i.grant_id=g.id LEFT JOIN host_grants h ON h.grant_id=g.id
        WHERE g.connection_id=? AND g.tenant=? ORDER BY g.id`,
      id,
      s.tenant,
    )
    const memberIssued = access.filter((g) => g.issuer !== 'owner').map((g) => String(g.id))
    if (memberIssued.length) block('member_issued_access', memberIssued)
    const counterpart = (host: string) => {
      const next = hosts[host]
      return next &&
        get('SELECT 1 FROM cli_hosts WHERE id=? AND tenant=? AND revoked=0 AND pub IS NOT NULL', next, target)
        ? next
        : null
    }
    const unmatched = access.filter((g) => g.host && !counterpart(String(g.host))).map((g) => String(g.id))
    if (unmatched.length) block('computer_without_counterpart', unmatched)

    const webhooks = all('SELECT id FROM webhook_sites WHERE conn=? AND tenant=? ORDER BY id', id, s.tenant).map((w) =>
      String(w.id),
    )
    // The target workspace's stop switches apply from the move on; the plan says when they differ from the old ones.
    const stops = (w: string) => ({
      paused: !!get('SELECT 1 FROM stops WHERE tenant=? AND paused=1', w),
      provider_stopped: !!get('SELECT 1 FROM provider_stops WHERE tenant=? AND provider=?', w, String(c.provider)),
      operations_stopped: all('SELECT op FROM operation_stops WHERE tenant=? ORDER BY op', w).map((o) => String(o.op)),
    })
    const [before, after] = [stops(s.tenant), stops(target)]
    return {
      connection: { id, provider: String(c.provider), label: String(c.label) },
      from: s.tenant,
      to: { id: target, label: String(to.label) },
      agent_access: access.map((g) => ({
        id: String(g.id),
        label: String(g.label),
        computer: g.host ? { from: String(g.host), to: counterpart(String(g.host)) } : null,
      })),
      webhooks,
      stops: { before, after, differ: JSON.stringify(before) !== JSON.stringify(after) },
      blockers: found,
    }
  }

  // The dry run: read-only, and what the operator's plan file is made from.
  api.get('/admin/connections/:id/move', async (r) => {
    const s = owner(r),
      id = connectionId.parse((r.params as { id: string }).id),
      q = planQuery.parse(r.query)
    return plan(s, id, q.workspace, q.hosts)
  })

  // The move: the owner, with a passkey (see passkeyRequired), one connection at a time, in one transaction.
  api.post('/admin/connections/:id/move', async (r, reply) => {
    const s = owner(r),
      id = connectionId.parse((r.params as { id: string }).id),
      b = moveInput.parse(r.body)
    return deps.tx(() => {
      const p = plan(s, id, b.workspace, b.hosts)
      if (p.blockers.length)
        return reply.code(409).send({ code: 'connection_move_blocked', detail: p.blockers[0].detail, ...p })
      run('UPDATE connections SET tenant=? WHERE id=?', b.workspace, id)
      for (const g of p.agent_access) {
        run('UPDATE grants SET tenant=? WHERE id=?', b.workspace, g.id)
        if (g.computer) run('UPDATE host_grants SET host=? WHERE grant_id=?', g.computer.to!, g.id)
      }
      for (const w of p.webhooks) run('UPDATE webhook_sites SET tenant=? WHERE id=?', b.workspace, w)
      const fromLabel = String(get('SELECT label FROM workspaces WHERE id=?', s.tenant)?.label ?? s.tenant)
      deps.event(s.tenant, 'Connection moved to ' + p.to.label, id)
      deps.event(b.workspace, 'Connection moved from ' + fromLabel, id)
      return { ...p, moved: true }
    })
  })
}

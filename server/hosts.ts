import { Refusal } from './refusal.ts'
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { digest, opaque } from './store.ts'

type Principal = { tenant: string; role: string }
export function hosts(
  api: FastifyInstance,
  db: DatabaseSync,
  origin: string,
  session: (r: FastifyRequest) => Principal,
  event: (tenant: string, action: string, id: string) => void,
  initializePolicy: boolean,
) {
  db.exec(`CREATE TABLE IF NOT EXISTS cli_hosts(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,label TEXT NOT NULL,ticket TEXT UNIQUE,expires INTEGER NOT NULL,pub TEXT,revoked INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS hosts_workspace ON cli_hosts(tenant);
    CREATE TABLE IF NOT EXISTS host_pairs(pair TEXT PRIMARY KEY REFERENCES pairs(id) ON DELETE CASCADE,host TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS host_grants(grant_id TEXT PRIMARY KEY,host TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS host_nonces(host TEXT,nonce TEXT,expires INTEGER,PRIMARY KEY(host,nonce));
    CREATE INDEX IF NOT EXISTS nonce_expiry ON host_nonces(expires);`)
  // The computers that said, when they connected, that their bridge may serve a group of accounts. The owner sees it before
  // approving a computer that asked, and on the list of computers after. A table of its own, so cli_hosts keeps its columns.
  db.exec('CREATE TABLE IF NOT EXISTS host_group(host TEXT PRIMARY KEY)')
  db.exec(
    'CREATE TABLE IF NOT EXISTS standalone_workspaces(tenant TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS host_policy(version INTEGER PRIMARY KEY)',
  )
  if (initializePolicy) {
    db.exec(`BEGIN IMMEDIATE;
      INSERT OR IGNORE INTO standalone_workspaces SELECT DISTINCT tenant FROM grants WHERE NOT EXISTS(SELECT 1 FROM host_policy);
      INSERT OR IGNORE INTO host_policy VALUES(1); COMMIT;`)
  }
  const initialized = !!db.prepare('SELECT 1 FROM host_policy').get()
  function deny(): never {
    throw new Refusal(403, 'Approved host required')
  }
  api.post('/admin/hosts', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') deny()
    const { label } = z.object({ label: z.string().trim().min(1).max(100) }).parse(r.body)
    const ticket = opaque(),
      id = randomUUID()
    db.prepare('INSERT INTO cli_hosts(id,tenant,label,ticket,expires) VALUES(?,?,?,?,?)').run(
      id,
      s.tenant,
      label,
      digest(ticket),
      Date.now() + 600000,
    )
    event(s.tenant, 'Host enrollment issued', id)
    return { id, ticket: id + '.' + ticket }
  })
  api.delete('/admin/hosts/:id', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') deny()
    const { id } = z.object({ id: z.string().uuid() }).parse(r.params)
    if (
      !db
        .prepare('UPDATE cli_hosts SET revoked=1,ticket=NULL WHERE id=? AND tenant=? AND revoked=0')
        .run(id, s.tenant).changes
    )
      deny()
    event(s.tenant, 'Host revoked', id)
    return { ok: true }
  })
  api.post('/v1/hosts/enroll', async (r) => {
    const b = z
      .object({
        ticket: z.string().regex(/^[a-f0-9-]{36}\.[\w-]{43}$/),
        key: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
        group_access: z.boolean().optional(),
      })
      .strict()
      .parse(r.body)
    const host = db
      .prepare(
        'UPDATE cli_hosts SET ticket=NULL,pub=? WHERE id=? AND ticket=? AND expires>? AND revoked=0 RETURNING id,tenant',
      )
      .get(b.key, b.ticket.slice(0, 36), digest(b.ticket.slice(37)), Date.now())
    if (!host) deny()
    if (b.group_access) db.prepare('INSERT OR REPLACE INTO host_group VALUES(?)').run(String(host.id))
    event(String(host.tenant), b.group_access ? 'Host connected (group access)' : 'Host connected', String(host.id))
    // Said back, so a computer talking to a broker that does not record it can tell.
    return { id: host.id, group_access: b.group_access === true }
  })

  // Connecting a computer without a ticket (release-056, Architect dacfb79b). The computer asks with its label and
  // key and prints a short code and a link; the owner opens the link signed in, compares the code and the key
  // fingerprint with the terminal, and approves with a passkey. The link carries a secret in its fragment (never sent
  // in a URL a server logs): only someone holding it sees or decides the request. Nothing ties a request to a
  // workspace before that approval, so no workspace sees another's waiting computers; the approval binds it to the
  // approver's workspace and creates the computer with the exact key the request was made with.
  db.exec(`CREATE TABLE IF NOT EXISTS host_requests(id TEXT PRIMARY KEY,label TEXT NOT NULL,pub TEXT NOT NULL,
    code TEXT NOT NULL,link TEXT NOT NULL,poll TEXT NOT NULL,source TEXT NOT NULL,expires INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'waiting',host TEXT,tenant TEXT);
    CREATE INDEX IF NOT EXISTS host_requests_waiting ON host_requests(state,expires);`)
  if (!(db.prepare('PRAGMA table_info(host_requests)').all() as { name: string }[]).some((c) => c.name === 'group_access'))
    db.exec('ALTER TABLE host_requests ADD COLUMN group_access INTEGER NOT NULL DEFAULT 0')
  const requestLife = 600000,
    perSource = 3,
    allWaiting = 200
  // Waiting requests are counted per network, not per address: an IPv4 /24 or an IPv6 /48, the smallest block one
  // party is commonly given. A few addresses in one place cannot then fill every slot, and the connection code, which
  // needs none, stays open to the owner whatever is waiting.
  const network = (ip: string) => {
    const bare = ip.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '')
    if (/^\d+\.\d+\.\d+\.\d+$/.test(bare)) return bare.split('.').slice(0, 3).join('.') + '.0/24'
    const [head, tail] = bare.split('%')[0].toLowerCase().split('::')
    const front = head ? head.split(':') : [],
      back = tail ? tail.split(':') : []
    const groups = [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill('0'), ...back]
    return groups.slice(0, 3).map((g) => parseInt(g || '0', 16).toString(16)).join(':') + '::/48'
  }
  // Letters and digits a person cannot mistake for one another when comparing by eye.
  const codeAlphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
  const shortCode = () =>
    Array.from(randomBytes(8), (b) => codeAlphabet[b % codeAlphabet.length])
      .join('')
      .replace(/^(.{4})/, '$1-')
  // The digest of the computer's public key, as `openpassword host connect` prints it.
  const keyFingerprint = (key: string) =>
    createHash('sha256')
      .update(Buffer.from(key, 'base64url'))
      .digest('hex')
      .slice(0, 16)
      .replace(/(.{4})(?!$)/g, '$1 ')
  const hostKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
  const requestId = z.object({ id: z.string().uuid() })
  function waitingRequest(id: string, link: string) {
    const row = db
      .prepare(
        "SELECT * FROM host_requests WHERE id=? AND link=? AND state='waiting' AND expires>?",
      )
      .get(id, digest(link), Date.now())
    if (!row)
      throw new Refusal(
        404,
        'This request has ended or the link is not complete. Run the command again',
      )
    return row
  }
  api.post('/v1/hosts/enrollments', async (r) => {
    const b = z
      .object({ label: z.string().trim().min(1).max(100), key: hostKey, group_access: z.boolean().optional() })
      .strict()
      .parse(r.body)
    const id = randomUUID(),
      code = shortCode(),
      link = opaque(),
      poll = opaque()
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare(
        "UPDATE host_requests SET state='expired' WHERE state='waiting' AND expires<=?",
      ).run(Date.now())
      const count = (where: string, ...args: string[]) =>
        Number(
          db
            .prepare("SELECT COUNT(*) AS n FROM host_requests WHERE state='waiting'" + where)
            .get(...args)!.n,
        )
      if (count(' AND source=?', network(r.ip)) >= perSource || count('') >= allWaiting)
        throw new Refusal(
          429,
          'Too many computers are waiting for approval. Try again in a few minutes, or connect this one with a connection code from Workspace → Computers',
        )
      db.prepare(
        'INSERT INTO host_requests(id,label,pub,code,link,poll,source,expires,group_access) VALUES(?,?,?,?,?,?,?,?,?)',
      ).run(id, b.label, b.key, code, digest(link), digest(poll), network(r.ip), Date.now() + requestLife, b.group_access ? 1 : 0)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    return {
      request_id: id,
      code,
      group_access: b.group_access === true,
      key_fingerprint: keyFingerprint(b.key),
      approve_url: origin + '/computers/approve/' + id + '#' + link,
      poll_token: poll,
      expires_at: new Date(Date.now() + requestLife).toISOString(),
      interval_seconds: 5,
    }
  })
  api.post('/v1/hosts/enrollments/:id/status', async (r) => {
    const { id } = requestId.parse(r.params)
    const { poll_token } = z
      .object({ poll_token: z.string().regex(/^[\w-]{43}$/) })
      .strict()
      .parse(r.body)
    const row = db
      .prepare('SELECT state,expires,host FROM host_requests WHERE id=? AND poll=?')
      .get(id, digest(poll_token))
    if (!row) deny()
    const state =
      row.state === 'waiting' && Number(row.expires) <= Date.now() ? 'expired' : String(row.state)
    return state === 'approved' ? { state, host_id: row.host } : { state }
  })
  // The page the link opens: what the owner compares with the terminal. Seeing it changes nothing. A POST only so the
  // link's secret travels in the body, never in a URL or a header a proxy might log or drop.
  api.post('/admin/host-requests/:id/view', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') deny()
    const { id } = requestId.parse(r.params)
    const { link } = z
      .object({ link: z.string().regex(/^[\w-]{43}$/) })
      .strict()
      .parse(r.body)
    const row = waitingRequest(id, link)
    return {
      id,
      label: row.label,
      code: row.code,
      key_fingerprint: keyFingerprint(String(row.pub)),
      group_access: Number(row.group_access) === 1,
      expires_at: new Date(Number(row.expires)).toISOString(),
    }
  })
  const decision = z
    .object({
      link: z.string().regex(/^[\w-]{43}$/),
      shown_code: z.string().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/),
    })
    .strict()
  api.post('/admin/host-requests/:id/approve', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') deny()
    const { id } = requestId.parse(r.params)
    const b = decision.parse(r.body)
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = waitingRequest(id, b.link)
      if (row.code !== b.shown_code)
        throw new Refusal(409, 'This is not the request you were shown. Reload the page')
      if (db.prepare('SELECT 1 FROM cli_hosts WHERE pub=? AND revoked=0').get(String(row.pub)))
        throw new Refusal(409, 'A computer with this key is already connected')
      const host = randomUUID()
      db.prepare(
        'INSERT INTO cli_hosts(id,tenant,label,ticket,expires,pub) VALUES(?,?,?,NULL,?,?)',
      ).run(host, s.tenant, String(row.label), Date.now(), String(row.pub))
      if (Number(row.group_access) === 1) db.prepare('INSERT INTO host_group VALUES(?)').run(host)
      db.prepare("UPDATE host_requests SET state='approved',host=?,tenant=? WHERE id=?").run(
        host,
        s.tenant,
        id,
      )
      event(s.tenant, Number(row.group_access) === 1 ? 'Host connected (group access)' : 'Host connected', host)
      db.exec('COMMIT')
      return { state: 'approved', host_id: host }
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  })
  api.post('/admin/host-requests/:id/deny', async (r) => {
    const s = session(r)
    if (s.role !== 'owner') deny()
    const { id } = requestId.parse(r.params)
    const b = decision.pick({ link: true }).strict().parse(r.body)
    waitingRequest(id, b.link)
    db.prepare(
      "UPDATE host_requests SET state='denied',tenant=? WHERE id=? AND state='waiting'",
    ).run(s.tenant, id)
    event(s.tenant, 'Computer connection refused', id)
    return { state: 'denied' }
  })
  const verified = new WeakMap<FastifyRequest, string>()
  let cleanup = 0
  function identity(r: FastifyRequest) {
    const proof = r.headers['openpassword-host']
    if (!proof) return undefined
    if (typeof proof !== 'string' || proof.length > 300) deny()
    const [id, time, nonce, sig, ...rest] = proof.split('.')
    const row = db
      .prepare(
        'SELECT id,label,pub,tenant FROM cli_hosts WHERE id=? AND revoked=0 AND pub IS NOT NULL',
      )
      .get(id)
    if (!row) deny()
    if (verified.get(r) === id) return row
    if (
      rest.length ||
      !/^\d{13}$/.test(time) ||
      Math.abs(Date.now() - Number(time)) > 60000 ||
      !/^[\w-]{22}$/.test(nonce) ||
      !/^[\w-]{86}$/.test(sig)
    )
      deny()
    const body =
      r.body === undefined ? '' : Buffer.isBuffer(r.body) ? r.body : JSON.stringify(r.body)
    const fingerprint = digest(
      JSON.stringify([
        origin,
        r.method,
        r.url,
        digest(r.headers.authorization || ''),
        digest(body),
      ]),
    )
    const key = createPublicKey({
      format: 'jwk',
      key: { kty: 'OKP', crv: 'Ed25519', x: String(row.pub) },
    })
    if (
      !verify(
        null,
        Buffer.from(['OpenPassword.host.1', id, time, nonce, fingerprint].join('.')),
        key,
        Buffer.from(sig, 'base64url'),
      )
    )
      deny()
    if (Date.now() > cleanup) {
      db.prepare('DELETE FROM host_nonces WHERE expires<?').run(Date.now())
      cleanup = Date.now() + 30000
    }
    if (
      !db
        .prepare('INSERT OR IGNORE INTO host_nonces VALUES(?,?,?)')
        .run(id, nonce, Number(time) + 60001).changes
    )
      deny()
    verified.set(r, id)
    return row
  }
  api.get('/v1/hosts/self', async (r) => {
    const host = identity(r)
    if (!host) deny()
    return { host_id: host.id, label: host.label, workspace: host.tenant }
  })
  function bound(r: FastifyRequest, grant: string, tenant: string) {
    const link = db.prepare('SELECT host FROM host_grants WHERE grant_id=?').get(grant)
    if (link && identity(r)?.id !== link.host) deny()
    if (!link && (managed(tenant) || r.headers['openpassword-host'])) deny()
  }
  function managed(t: string) {
    if (initialized && !db.prepare('SELECT 1 FROM standalone_workspaces WHERE tenant=?').get(t))
      return true
    return !!db.prepare('SELECT 1 FROM cli_hosts WHERE tenant=? AND pub IS NOT NULL LIMIT 1').get(t)
  }
  return { identity, bound, managed }
}

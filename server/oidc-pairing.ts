// op-app-handshake/v1: connecting an application with one pasted token and a six-character check, over the OpenID
// Connect provider. The owner makes an invite; the application claims it with its own return address and a fresh
// X25519 key; the owner compares what was claimed and approves; the application collects its client. No address or
// secret is typed or copied by hand. See docs/specs/op-app-handshake-v1.md.
import { createCipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { formTarget } from './delegation.ts'
import { opaque, digest } from './store.ts'

type Session = { token: string; tenant: string; role: string }
type Row = Record<string, any>
const inviteMs = 600000
const protocol = 'op-app-handshake/v1'
const loopback = (url: URL) => url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)
const pid = z.string().regex(/^pair_[0-9a-f-]{36}$/),
  secretShape = z.string().regex(/^[A-Za-z0-9_-]{43}$/)

// What the owner compares on both screens: it covers the invite, the return address and the application's key.
export const counterCode = (id: string, redirect: string, publicKey: string) =>
  createHash('sha256').update([protocol, id, redirect, publicKey].join('\n')).digest('hex').slice(0, 6)

// The client secret, readable only by the holder of the private half of the claimed key.
function sealTo(publicKey: string, id: string, clientId: string, secret: string) {
  const theirs = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: publicKey }, format: 'jwk' }),
    ours = generateKeyPairSync('x25519')
  const shared = diffieHellman({ privateKey: ours.privateKey, publicKey: theirs })
  const key = Buffer.from(hkdfSync('sha256', shared, id, protocol + ' client_secret', 32)),
    iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(clientId))
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
  return {
    epk: ours.publicKey.export({ format: 'jwk' }).x as string,
    iv: iv.toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
  }
}

// Whether the secret can be sealed to this key: not every 32 bytes are one the library will agree with.
const usable = (publicKey: string) => {
  try {
    sealTo(publicKey, '', '', '')
    return true
  } catch {
    return false
  }
}

export function oidcPairing(
  api: FastifyInstance,
  db: DatabaseSync,
  origin: string,
  session: (r: FastifyRequest) => Session,
  event: (t: string, a: string, s: string) => unknown,
) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS oidc_pairings(id TEXT PRIMARY KEY,tenant TEXT,hash TEXT,local INTEGER,days INTEGER,expires INTEGER,name TEXT,redirect TEXT,client TEXT,public_key TEXT,app TEXT)',
  )
  const run = (sql: string, ...p: (string | number | null)[]) => db.prepare(sql).run(...p)
  const get = (sql: string, ...p: (string | number)[]) => db.prepare(sql).get(...p) as Row | undefined
  const live = (id: string) => get('SELECT * FROM oidc_pairings WHERE id=? AND expires>?', id, Date.now())
  // The holder of the invite's secret, or nobody: an unknown invite and a wrong secret are answered alike.
  const holder = (id: string, secret: string) => {
    const p = live(id)
    return p && timingSafeEqual(Buffer.from(digest(secret)), Buffer.from(String(p.hash))) ? p : undefined
  }
  const owner = (r: FastifyRequest) => {
    const s = session(r)
    if (s.role !== 'owner') throw Object.assign(Error('Only the owner connects applications'), { statusCode: 403 })
    return s
  }
  const mine = (r: FastifyRequest) => {
    const s = owner(r),
      p = live((r.params as { id: string }).id)
    if (!p || p.tenant !== s.tenant) throw Object.assign(Error('This invite has ended'), { statusCode: 404 })
    return { s, p }
  }

  api.post('/admin/pairings', async (r) => {
    const s = owner(r),
      b = z
        .object({ local: z.boolean().default(false), days: z.number().int().min(1).max(365).default(365) })
        .strict()
        .parse(r.body)
    const id = 'pair_' + randomUUID(),
      secret = opaque(),
      expires = Date.now() + inviteMs
    run('DELETE FROM oidc_pairings WHERE expires<=?', Date.now())
    run('INSERT INTO oidc_pairings VALUES(?,?,?,?,?,?,NULL,NULL,NULL,NULL,NULL)', id, s.tenant, digest(secret), Number(b.local), b.days, expires)
    event(s.tenant, 'Application invite made', id)
    return {
      id,
      expires_at: new Date(expires).toISOString(),
      token: 'op1.' + Buffer.from(JSON.stringify({ v: 1, iss: origin, pid: id, t: secret })).toString('base64url'),
    }
  })
  // What the owner is asked to compare. Nothing is shown to approve until an application has claimed the invite.
  api.get('/admin/pairings/:id', async (r) => {
    const { p } = mine(r)
    if (!p.public_key) return { state: 'invited' }
    return {
      state: p.app ? 'approved' : 'claimed',
      app_name: p.name,
      redirect_uri: p.redirect,
      client_type: p.client,
      code: counterCode(p.id, p.redirect, p.public_key),
    }
  })
  api.delete('/admin/pairings/:id', async (r, reply) => {
    const { p } = mine(r)
    // An approval that was never collected is withdrawn with its invite.
    if (p.app) run('UPDATE delegation_apps SET active=0,version=version+1 WHERE id=?', p.app)
    run('DELETE FROM oidc_pairings WHERE id=?', p.id)
    return reply.code(204).send()
  })
  api.post('/admin/pairings/:id/approve', async (r, reply) => {
    const { s, p } = mine(r),
      { code } = z.object({ code: z.string().max(12) }).strict().parse(r.body)
    // The code names the claim the owner saw.
    if (!p.public_key || p.app || code !== counterCode(p.id, p.redirect, p.public_key))
      return reply.code(409).send({ detail: 'This is not the claim that is waiting' })
    const app = 'app_' + randomUUID()
    db.exec('BEGIN IMMEDIATE')
    try {
      run(
        'INSERT INTO delegation_apps VALUES(?,?,?,?,?,?,1,1)',
        app,
        s.tenant,
        p.name,
        p.redirect,
        new URL(p.redirect).hostname,
        Date.now() + p.days * 86400000,
      )
      // A web application's secret is made when it collects; until then no secret opens this client.
      run('INSERT INTO delegation_policies VALUES(?,?,0,NULL)', app, '[]')
      run('INSERT INTO oidc_clients VALUES(?,?,?)', app, p.client === 'server' ? digest(opaque()) : null, p.local)
      run('UPDATE oidc_pairings SET app=?,expires=? WHERE id=?', app, Date.now() + inviteMs, p.id)
      event(s.tenant, 'Application connected', app)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    return { client_id: app }
  })

  api.post('/oidc/pair/claim', { bodyLimit: 4096 }, async (r, reply) => {
    const b = z
      .object({
        pid,
        t: secretShape,
        app_name: z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/),
        redirect_uri: z.url().max(1000),
        client_type: z.enum(['server', 'native']),
        public_key: secretShape,
      })
      .strict()
      .safeParse(r.body)
    // Checked before the claim is recorded: an invite takes one claim, so a bad key must not use it up.
    if (!b.success || !usable(b.data.public_key)) return reply.code(400).send({ error: 'invalid_request' })
    const c = b.data,
      p = holder(c.pid, c.t)
    if (!p) return reply.code(401).send({ error: 'invalid_invite' })
    const uri = new URL(c.redirect_uri)
    if (
      (uri.protocol !== 'https:' && !(loopback(uri) && p.local)) ||
      uri.username ||
      uri.password ||
      uri.hash ||
      uri.search ||
      !formTarget(c.redirect_uri)
    )
      return reply.code(422).send({ error: 'invalid_redirect_uri' })
    // One claim per invite. The same claim again, after a lost answer, gets the same code.
    if (p.public_key && (p.public_key !== c.public_key || p.redirect !== c.redirect_uri || p.client !== c.client_type))
      return reply.code(409).send({ error: 'already_claimed' })
    if (!p.public_key)
      run('UPDATE oidc_pairings SET name=?,redirect=?,client=?,public_key=? WHERE id=?', c.app_name, c.redirect_uri, c.client_type, c.public_key, c.pid)
    return { code: counterCode(c.pid, c.redirect_uri, c.public_key), expires_at: new Date(p.expires).toISOString() }
  })

  api.post('/oidc/pair/finalize', { bodyLimit: 4096 }, async (r, reply) => {
    const b = z.object({ pid, t: secretShape }).strict().safeParse(r.body)
    if (!b.success) return reply.code(400).send({ error: 'invalid_request' })
    const p = holder(b.data.pid, b.data.t)
    if (!p || !p.public_key) return reply.code(401).send({ error: 'invalid_invite' })
    if (!p.app) return reply.code(202).send({ status: 'pending' })
    const secret = p.client === 'server' ? opaque() : null
    // The whole answer is made before anything changes, so a failure leaves the invite to be collected.
    const answer = {
      issuer: origin,
      client_id: p.app,
      ...(secret ? { client_secret_sealed: sealTo(p.public_key, p.id, p.app, secret) } : {}),
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      // Collected once: the invite goes with it.
      if (!run('DELETE FROM oidc_pairings WHERE id=?', p.id).changes) {
        db.exec('ROLLBACK')
        return reply.code(401).send({ error: 'invalid_invite' })
      }
      if (secret && !run('UPDATE oidc_clients SET secret_hash=? WHERE app=?', digest(secret), p.app).changes)
        throw Error('The application is no longer registered')
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    reply.header('Pragma', 'no-cache')
    return answer
  })
}

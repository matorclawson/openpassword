// OpenPassword as a sign-in provider: OpenID Connect, authorization code with PKCE (S256) only. An application is one
// the owner registered under Applications with an `oidc` setting; who may sign in to it is who belongs to its
// workspace. ID tokens are RS256, which every client library accepts; /delegate keeps its own Ed25519 key.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { approvalScript, esc, formTarget } from './delegation.ts'
import type { StepUp } from './passkeys.ts'
import { opaque, digest } from './store.ts'

type Session = { token: string; tenant: string; role: string; member: string | null }
type Row = Record<string, any>
const tokenSeconds = 600
const verifierShape = /^[A-Za-z0-9._~-]{43,128}$/

export function oidc(
  api: FastifyInstance,
  db: DatabaseSync,
  origin: string,
  session: (r: FastifyRequest) => Session,
  seal: (v: unknown, id: string) => string,
  open: (v: string, id: string) => any,
  event: (t: string, a: string, s: string) => unknown,
) {
  db.exec(`CREATE TABLE IF NOT EXISTS oidc_signer(id INTEGER PRIMARY KEY,envelope TEXT);
  CREATE TABLE IF NOT EXISTS oidc_attempts(id TEXT PRIMARY KEY,app TEXT,version INTEGER,state TEXT,nonce TEXT,challenge TEXT,expires INTEGER,session TEXT,csrf TEXT,max_age INTEGER);
  CREATE TABLE IF NOT EXISTS oidc_codes(hash TEXT PRIMARY KEY,app TEXT,version INTEGER,nonce TEXT,challenge TEXT,session TEXT,tenant TEXT,member TEXT,expires INTEGER,used INTEGER);
  CREATE TABLE IF NOT EXISTS oidc_tokens(hash TEXT PRIMARY KEY,code TEXT,app TEXT,version INTEGER,session TEXT,tenant TEXT,member TEXT,expires INTEGER);
  CREATE TABLE IF NOT EXISTS oidc_signins(session TEXT PRIMARY KEY,at INTEGER NOT NULL);
  CREATE TRIGGER IF NOT EXISTS oidc_login AFTER INSERT ON sessions BEGIN
    INSERT OR REPLACE INTO oidc_signins VALUES(NEW.token,CAST(strftime('%s','now') AS INTEGER)); END;
  CREATE TRIGGER IF NOT EXISTS oidc_logout AFTER DELETE ON sessions BEGIN
    DELETE FROM oidc_signins WHERE session=OLD.token;
    DELETE FROM oidc_codes WHERE session=OLD.token;
    DELETE FROM oidc_tokens WHERE session=OLD.token; END;`)
  const run = (sql: string, ...p: (string | number | null)[]) => db.prepare(sql).run(...p)
  const get = (sql: string, ...p: (string | number)[]) => db.prepare(sql).get(...p) as Row | undefined

  // The application, while it is one of ours to sign in to: active, within its days, and set up for this protocol.
  const client = (id: string) =>
    get(
      'SELECT a.*,c.secret_hash FROM delegation_apps a JOIN oidc_clients c ON c.app=a.id WHERE a.id=? AND a.active=1 AND a.expires>?',
      id,
      Date.now(),
    )
  // When this session's person signed in, in seconds; unknown for a session made before this was recorded.
  const signedIn = (session: string) => get('SELECT at FROM oidc_signins WHERE session=?', session)?.at as number | undefined
  // Whether the sign-in is older than the application accepts.
  const stale = (attempt: Row, session: string) => {
    const at = signedIn(session)
    if (attempt.max_age === null) return false
    // A time ahead of the clock says nothing about how long ago it was.
    const age = at === undefined ? -1 : Math.floor(Date.now() / 1000) - at
    return age < 0 || age > attempt.max_age
  }
  const signingKey = () => {
    if (!get('SELECT id FROM oidc_signer WHERE id=1'))
      run(
        'INSERT OR IGNORE INTO oidc_signer VALUES(1,?)',
        seal(
          generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
          'oidc/signing-key',
        ),
      )
    return createPrivateKey(open(get('SELECT envelope FROM oidc_signer WHERE id=1')!.envelope, 'oidc/signing-key'))
  }
  const publicJwk = () => {
    const jwk = createPublicKey(signingKey()).export({ format: 'jwk' })
    return { ...jwk, alg: 'RS256', use: 'sig', kid: digest(JSON.stringify([jwk.n, jwk.e])).slice(0, 20) }
  }
  // Who a code or token speaks for, as they are now; nothing once they are signed out or removed.
  const person = (row: Row) => {
    if (!get('SELECT token FROM sessions WHERE token=? AND expires>?', row.session, Date.now())) return
    const username = (id: string) => get('SELECT username FROM profile_password WHERE id=?', id)?.username as string
    if (!row.member) {
      // One identifier for the owner, the same one /delegate uses, whichever workspace they are in.
      const sub = get('SELECT subject FROM delegation_owner WHERE id=1')!.subject as string
      const name = username('owner') || 'owner'
      return { sub, preferred_username: name, name, role: 'owner' }
    }
    const m = get('SELECT * FROM members WHERE id=? AND tenant=? AND active=1', row.member, row.tenant)
    return m && { sub: m.id as string, preferred_username: username(m.id) || (m.label as string), name: m.label as string, role: m.role as string }
  }

  api.get('/.well-known/openid-configuration', async () => ({
    issuer: origin,
    authorization_endpoint: origin + '/oidc/authorize',
    token_endpoint: origin + '/oidc/token',
    userinfo_endpoint: origin + '/oidc/userinfo',
    jwks_uri: origin + '/oidc/jwks',
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    scopes_supported: ['openid', 'profile'],
    claims_supported: ['sub', 'preferred_username', 'name', 'role', 'auth_time'],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    op_pairing_claim_endpoint: origin + '/oidc/pair/claim',
    op_pairing_finalize_endpoint: origin + '/oidc/pair/finalize',
  }))
  api.get('/oidc/jwks', async () => ({ keys: [publicJwk()] }))

  api.get('/oidc/authorize', async (r, reply) => {
    const q = r.query as Record<string, unknown>,
      one = (name: string) => (typeof q[name] === 'string' ? (q[name] as string) : '')
    // Without a known application and its own redirect address there is nowhere safe to send an answer.
    const a = client(one('client_id'))
    if (!a || a.callback !== one('redirect_uri')) return reply.code(400).send({ error: 'invalid_client' })
    const state = one('state'),
      nonce = one('nonce')
    const refuse = (error: string) => answer(reply, a.callback, state, { error })
    if (one('response_type') !== 'code') return refuse('unsupported_response_type')
    if (!one('scope').split(' ').includes('openid')) return refuse('invalid_scope')
    if (
      one('code_challenge_method') !== 'S256' ||
      !/^[A-Za-z0-9_-]{43}$/.test(one('code_challenge')) ||
      state.length > 1024 ||
      nonce.length > 1024
    )
      return refuse('invalid_request')
    // Consent is always asked here, so a request to answer without showing anything cannot be met.
    if (one('prompt').split(' ').includes('none')) return refuse('interaction_required')
    // RFC 6749 section 3.1: a parameter is given once. A repeated one would otherwise read as absent.
    if (Object.values(q).some((v) => typeof v !== 'string')) return refuse('invalid_request')
    const maxAge = one('max_age')
    if (q.max_age !== undefined && !/^\d{1,9}$/.test(maxAge)) return refuse('invalid_request')
    // Signing in again from here is not offered, so a request that insists on it is refused, not passed over.
    if (one('prompt').split(' ').includes('login') || (maxAge && Number(maxAge) === 0)) return refuse('login_required')
    const id = 'oidc_' + opaque()
    run('DELETE FROM oidc_attempts WHERE expires<=?', Date.now())
    run(
      'INSERT INTO oidc_attempts VALUES(?,?,?,?,?,?,?,NULL,NULL,?)',
      id,
      a.id,
      a.version,
      state,
      nonce,
      one('code_challenge'),
      Date.now() + 600000,
      maxAge ? Number(maxAge) : null,
    )
    return reply.redirect(origin + '/oidc/confirm?attempt=' + id, 303)
  })
  function answer(reply: FastifyReply, callback: string, state: string, values: Record<string, string>) {
    const url = new URL(callback)
    url.search = new URLSearchParams({ ...values, ...(state ? { state } : {}), iss: origin }).toString()
    return reply.redirect(url.href, 303)
  }
  const page = (reply: FastifyReply, csp: string, body: string) =>
    reply
      .type('text/html')
      .header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; style-src 'unsafe-inline'" + csp)
      .send(
        '<!doctype html><meta name="viewport" content="width=device-width"><title>Confirm sign-in · OpenPassword</title><main style="max-width:34rem;margin:12vh auto;padding:2rem;font:1rem system-ui;color:#25221e"><strong>OpenPassword</strong>' +
          body +
          '</main>',
      )

  api.get('/oidc/confirm', async (r, reply) => {
    const { attempt } = z.object({ attempt: z.string().max(100) }).parse(r.query),
      t = get('SELECT * FROM oidc_attempts WHERE id=? AND expires>?', attempt, Date.now()),
      a = t && client(t.app)
    if (!t || !a || a.version !== t.version)
      return page(reply.code(403), '', '<h1>This sign-in has ended</h1><p>Go back to the application and start again.</p>')
    let s: Session
    try {
      s = session(r)
    } catch {
      return page(
        reply.code(401),
        '',
        '<h1>Sign in first</h1><p><a href="/" target="_blank" rel="noopener">Sign in to OpenPassword</a>, then <a href="/oidc/confirm?attempt=' +
          esc(attempt) +
          '">continue to ' +
          esc(a.label) +
          '</a>.</p>',
      )
    }
    if (s.tenant !== a.tenant || (t.session && s.token !== t.session))
      return page(
        reply.code(403),
        '',
        '<h1>Another workspace</h1><p>' +
          esc(a.label) +
          ' belongs to a workspace you are not in now. Switch to it in OpenPassword, then start again.</p>',
      )
    if (stale(t, s.token)) return answer(reply, a.callback, t.state, { error: 'login_required' })
    const csrf = opaque()
    run('UPDATE oidc_attempts SET session=?,csrf=? WHERE id=?', s.token, digest(csrf), attempt)
    const approval = await api.getDecorator<StepUp>('stepUp').offer(s.member || 'owner', s.token, 'oidc:' + attempt)
    const nonce = approval ? opaque() : ''
    return page(
      reply,
      "; form-action 'self'" + formTarget(String(a.callback)) + (approval ? "; script-src 'nonce-" + nonce + "'" : ''),
      '<h1>Sign in to ' +
        esc(a.label) +
        '?</h1><p>Share your name and role in this workspace with ' +
        esc(a.audience) +
        '.</p><form method="post" action="/oidc/confirm"><input type="hidden" name="attempt" value="' +
        esc(attempt) +
        '"><input type="hidden" name="csrf" value="' +
        csrf +
        '">' +
        (approval
          ? '<input type="hidden" name="approval_id" value="' + esc(approval.id) + '"><input type="hidden" name="approval">'
          : '') +
        '<button style="padding:.7rem 1rem">Confirm sign-in</button></form>' +
        (approval ? '<p role="alert" id="failed"></p>' + approvalScript(nonce, approval.options) : ''),
    )
  })

  api.post('/oidc/confirm', async (r, reply) => {
    const s = session(r)
    if (r.headers.origin !== origin) return reply.code(403).send({ error: 'access_denied' })
    const { attempt, csrf, approval_id, approval } = z
      .object({
        attempt: z.string().max(100),
        csrf: z.string().max(128),
        approval_id: z.string().max(128).optional(),
        approval: z.string().max(12000).optional(),
      })
      .strict()
      .parse(r.body)
    await api
      .getDecorator<StepUp>('stepUp')
      .confirm(s.member || 'owner', s.token, 'oidc:' + attempt, approval_id, approval)
    const t = get(
        'SELECT * FROM oidc_attempts WHERE id=? AND session=? AND csrf=? AND expires>?',
        attempt,
        session(r).token,
        digest(csrf),
        Date.now(),
      ),
      a = t && client(t.app)
    if (!t || !a || a.tenant !== s.tenant || t.version !== a.version)
      return reply.code(403).send({ error: 'access_denied' })
    if (!run('DELETE FROM oidc_attempts WHERE id=?', attempt).changes)
      return reply.code(403).send({ error: 'access_denied' })
    if (stale(t, s.token)) return answer(reply, a.callback, t.state, { error: 'login_required' })
    const code = opaque()
    run(
      'INSERT INTO oidc_codes VALUES(?,?,?,?,?,?,?,?,?,0)',
      digest(code),
      a.id,
      a.version,
      t.nonce,
      t.challenge,
      s.token,
      s.tenant,
      s.member,
      Date.now() + 60000,
    )
    event(s.tenant, 'Signed in to an application', a.id)
    return answer(reply, a.callback, t.state, { code })
  })

  // RFC 6749 section 2.3: the secret by HTTP Basic or in the form, never both; an application without a secret sends
  // neither. Anything else in the Authorization header is refused, not passed over.
  function presented(header: string | undefined, body: Record<string, string>) {
    if (header === undefined) return { id: body.client_id || '', secret: body.client_secret || '', basic: false }
    const encoded = /^Basic ([A-Za-z0-9+/]+={0,2})$/.exec(header)?.[1]
    const pair = encoded ? Buffer.from(encoded, 'base64').toString() : ''
    const colon = pair.indexOf(':')
    if (colon < 0 || body.client_secret !== undefined) return
    try {
      const id = decodeURIComponent(pair.slice(0, colon)),
        secret = decodeURIComponent(pair.slice(colon + 1))
      if (body.client_id !== undefined && body.client_id !== id) return
      return { id, secret, basic: true }
    } catch {
      return
    }
  }
  const form = z.record(z.string(), z.string().max(2048))
  api.post('/oidc/token', { bodyLimit: 4096 }, async (r, reply) => {
    // RFC 6749 section 5.1, beside the Cache-Control every answer carries.
    reply.header('Pragma', 'no-cache')
    const refuse = (status: number, error: string) => {
      if (status === 401) reply.header('WWW-Authenticate', 'Basic realm="openpassword"')
      return reply.code(status).send({ error })
    }
    const parsed = form.safeParse(r.body ?? {})
    if (!parsed.success) return refuse(400, 'invalid_request')
    const body = parsed.data,
      sent = presented(r.headers.authorization, body)
    if (!sent) return refuse(401, 'invalid_client')
    const a = client(sent.id)
    const proven =
      a &&
      (a.secret_hash
        ? !!sent.secret && timingSafeEqual(Buffer.from(digest(sent.secret)), Buffer.from(String(a.secret_hash)))
        : !sent.secret && !sent.basic)
    if (!a || !proven) return refuse(401, 'invalid_client')
    if (body.grant_type !== 'authorization_code') return refuse(400, 'unsupported_grant_type')
    const hash = digest(body.code || ''),
      g = get('SELECT * FROM oidc_codes WHERE hash=?', hash),
      verifier = body.code_verifier || ''
    if (!g || g.app !== a.id) return refuse(400, 'invalid_grant')
    // A code works once. Presented again, however late and whatever comes with it, what it issued is withdrawn.
    const replayed = () => {
      run('DELETE FROM oidc_tokens WHERE code=?', hash)
      return refuse(400, 'invalid_grant')
    }
    if (g.used) return replayed()
    if (
      g.version !== a.version ||
      g.expires <= Date.now() ||
      body.redirect_uri !== a.callback ||
      !verifierShape.test(verifier) ||
      createHash('sha256').update(verifier).digest('base64url') !== g.challenge
    )
      return refuse(400, 'invalid_grant')
    if (!run('UPDATE oidc_codes SET used=1 WHERE hash=? AND used=0', hash).changes) return replayed()
    const who = person(g)
    if (!who) return refuse(400, 'invalid_grant')
    const access = opaque(),
      now = Math.floor(Date.now() / 1000)
    run('DELETE FROM oidc_tokens WHERE expires<=?', Date.now())
    run('DELETE FROM oidc_codes WHERE expires<=?', Date.now() - tokenSeconds * 1000)
    run(
      'INSERT INTO oidc_tokens VALUES(?,?,?,?,?,?,?,?)',
      digest(access),
      hash,
      a.id,
      a.version,
      g.session,
      g.tenant,
      g.member,
      Date.now() + tokenSeconds * 1000,
    )
    const authTime = signedIn(g.session)
    const part = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url')
    const unsigned =
      part({ alg: 'RS256', typ: 'JWT', kid: publicJwk().kid }) +
      '.' +
      part({ iss: origin, aud: a.id, iat: now, exp: now + tokenSeconds, ...(g.nonce ? { nonce: g.nonce } : {}), ...(authTime ? { auth_time: authTime } : {}), ...who })
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: tokenSeconds,
      scope: 'openid profile',
      id_token: unsigned + '.' + sign('sha256', Buffer.from(unsigned), signingKey()).toString('base64url'),
    }
  })

  api.get('/oidc/userinfo', async (r, reply) => {
    const bearer = /^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(r.headers.authorization || '')?.[1]
    const t = bearer ? get('SELECT * FROM oidc_tokens WHERE hash=? AND expires>?', digest(bearer), Date.now()) : undefined
    const a = t && client(t.app)
    const who = t && a && a.version === t.version ? person(t) : undefined
    if (!who) return reply.code(401).header('WWW-Authenticate', 'Bearer error="invalid_token"').send({ error: 'invalid_token' })
    return who
  })
}

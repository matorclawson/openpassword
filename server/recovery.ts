// Password recovery without email. The browser that asked holds a cookie and shows a challenge; whoever operates the
// host turns that challenge into a code with the operator token; only that browser can spend the code, once.
import type { FastifyInstance } from 'fastify'
import type { DatabaseSync } from 'node:sqlite'
import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { z } from 'zod'
import { discardPending } from './passkeys.ts'
import { Refusal } from './refusal.ts'
import { digest } from './store.ts'
import { foldedName, username } from './usernames.ts'

const derive = promisify(scrypt)
const LASTS = 600000
const OPEN_MAX = 1000
const hex32 = z.string().regex(/^[0-9a-f]{32}$/)

function refuse(statusCode: number, message: string): never {
  throw new Refusal(statusCode, message)
}

export function recovery(
  api: FastifyInstance,
  db: DatabaseSync,
  origin: string,
  admin: string,
  // Which form of the command this installation takes, as for first-run setup.
  help: 'service' | 'local' | 'user',
  event: (tenant: string, action: string, subject: string) => void,
) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS password_resets(challenge TEXT PRIMARY KEY,browser TEXT NOT NULL,username TEXT NOT NULL,code TEXT,account TEXT,expires INTEGER NOT NULL,passkeys INTEGER NOT NULL DEFAULT 0)',
  )
  const cookie = (value: string, age: number) =>
    'op_reset=' + value + '; Path=/api/auth/reset; HttpOnly; SameSite=Strict; Max-Age=' + age +
    (origin.startsWith('https:') ? '; Secure' : '')
  // No name means the owner.
  function named(name: string) {
    const found = name
      ? db.prepare('SELECT id FROM profile_password WHERE username=?').get(name)
      : db.prepare("SELECT 'owner' AS id FROM console_owner WHERE id=1").get()
    return found ? String(found.id) : undefined
  }
  // A member who was removed has no account to recover.
  function account(id: string) {
    const password = db.prepare('SELECT username,hash FROM profile_password WHERE id=?').get(id)
    if (id === 'owner') return { id, password, tenant: 'default', role: 'owner' }
    const member = db.prepare('SELECT tenant,role FROM members WHERE id=? AND active=1').get(id)
    return member ? { id, password, tenant: String(member.tenant), role: String(member.role) } : undefined
  }
  const expire = () => db.prepare('DELETE FROM password_resets WHERE expires<=?').run(Date.now())

  // Answered the same whether or not the name has an account.
  api.post('/auth/reset/begin', async (r, reply) => {
    const b = z.object({ username: z.string().trim().max(80) }).strict().parse(r.body)
    if (!db.prepare('SELECT 1 FROM console_owner WHERE id=1').get()) refuse(409, 'Set up this server first')
    expire()
    if (Number(db.prepare('SELECT count(*) AS n FROM password_resets').get()!.n) >= OPEN_MAX)
      refuse(429, 'Try again in ten minutes')
    const challenge = randomBytes(16).toString('hex'),
      browser = randomBytes(32).toString('base64url')
    db.prepare('INSERT INTO password_resets VALUES(?,?,?,NULL,NULL,?,0)').run(challenge, digest(browser), b.username, Date.now() + LASTS)
    reply.header('Set-Cookie', cookie(browser, LASTS / 1000))
    return { challenge, help }
  })

  // The host's proof names one challenge. The answer says whose password the code will set.
  api.post('/auth/reset/confirm', async (r) => {
    const b = z
      .object({ challenge: hex32, issued: z.number().int(), removePasskeys: z.boolean(), proof: z.string().regex(/^[0-9a-f]{64}$/) })
      .strict()
      .parse(r.body)
    const expected = createHmac('sha256', Buffer.from(admin, 'hex'))
      .update('OpenPassword/reset/v1/' + b.issued + '/' + b.challenge + (b.removePasskeys ? '/remove-passkeys' : ''))
      .digest('hex')
    if (Math.abs(Date.now() - b.issued) > 30000 || !timingSafeEqual(Buffer.from(expected), Buffer.from(b.proof)))
      refuse(403, 'Reset unavailable')
    expire()
    const row = db.prepare('SELECT username,code FROM password_resets WHERE challenge=?').get(b.challenge)
    if (!row) refuse(404, 'No such challenge, or it has expired')
    if (row.code) refuse(409, 'This challenge already has a code: start again in the browser')
    const id = named(String(row.username))
    const who = id ? account(id) : undefined
    if (!who) refuse(404, 'No account has that username')
    const code = randomBytes(16).toString('hex')
    // The code is for this account from here on, whoever holds the name when it is spent.
    db.prepare('UPDATE password_resets SET code=?,account=?,passkeys=? WHERE challenge=?').run(digest(code), who.id, b.removePasskeys ? 1 : 0, b.challenge)
    return {
      origin,
      username: who.password ? String(who.password.username) : null,
      role: who.role,
      // How many the code will remove, or keep.
      passkeys: Number(db.prepare('SELECT count(*) AS n FROM passkeys WHERE profile=?').get(who.id)!.n),
      code,
    }
  })

  api.post('/auth/reset/finish', async (r, reply) => {
    const b = z
      .object({ code: hex32, password: z.string().min(12).max(256), username: username.optional() })
      .strict()
      .parse(r.body)
    const browser = (r.headers.cookie || '').split(/;\s*/).find((x) => x.startsWith('op_reset='))?.slice(9)
    const ended = () => refuse(403, 'Incorrect or expired code')
    if (!browser) ended()
    const salt = randomBytes(16).toString('hex'),
      hash = ((await derive(b.password, salt, 64)) as Buffer).toString('hex')
    db.exec('BEGIN IMMEDIATE')
    try {
      expire()
      const row =
        db.prepare('SELECT challenge,account,passkeys FROM password_resets WHERE browser=? AND code=?').get(digest(browser!), digest(b.code)) ?? ended()
      const who = account(String(row.account)) ?? ended()
      if (who.password) {
        db.prepare('UPDATE profile_password SET salt=?,hash=? WHERE id=?').run(salt, hash, who.id)
      } else {
        const name = b.username ?? refuse(422, 'This account has no username yet: choose one')
        if (db.prepare('SELECT username FROM profile_password').all().some((other) => foldedName(other.username) === foldedName(name)))
          refuse(409, 'Username unavailable')
        db.prepare('INSERT INTO profile_password VALUES(?,?,?,?)').run(who.id, name, salt, hash)
      }
      // A profile with a passkey on record must approve every change with it. One that is lost, or was made for another
      // address, would leave the account signed in and unable to change anything, so the host may have them removed.
      if (row.passkeys) {
        db.prepare('DELETE FROM passkey_added WHERE id IN (SELECT id FROM passkeys WHERE profile=?)').run(who.id)
        db.prepare('DELETE FROM passkeys WHERE profile=?').run(who.id)
      }
      // Every session of this profile ends, and what it was about to approve.
      discardPending(db, who.id)
      if (who.id === 'owner') db.prepare('DELETE FROM sessions WHERE token NOT IN (SELECT session FROM session_members)').run()
      else db.prepare('DELETE FROM sessions WHERE token IN (SELECT session FROM session_members WHERE member=?)').run(who.id)
      db.prepare('DELETE FROM password_resets WHERE account=?').run(who.id)
      event(who.tenant, row.passkeys ? 'Password reset and passkeys removed from the host' : 'Password reset from the host', who.id)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    reply.header('Set-Cookie', cookie('', 0))
    return { ok: true }
  })
}

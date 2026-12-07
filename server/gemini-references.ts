import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { Refusal } from './refusal.ts'
import { digest } from './store.ts'

// Reference images for gemini.image.edit are staged one by one before the call, because the images of one edit are
// far larger than an invocation body may be. Each is kept sealed, for its grant only, for one hour.
export const referenceBytesMax = 524288
export const referencesPerGrant = 32
const referenceLifetime = 3600000
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')
type Scope = { tenant: string; actor: string; conn: string }
export type ResolvedReference = {
  position: number
  reference_id: string
  sha256: string
  size_bytes: number
  base64: string
}
const refuse = (status: number, message: string): never => {
  throw new Refusal(status, message)
}
export function geminiReferences(
  db: DatabaseSync,
  seal: (v: unknown, a: string) => string,
  open: (v: string, a: string) => any,
  clock: () => number = Date.now,
) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS gemini_references(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,actor TEXT NOT NULL,conn TEXT NOT NULL,sha256 TEXT NOT NULL,size INTEGER NOT NULL,created INTEGER NOT NULL,expires INTEGER NOT NULL,content TEXT NOT NULL);CREATE UNIQUE INDEX IF NOT EXISTS gemini_references_by_grant ON gemini_references(actor,sha256);CREATE INDEX IF NOT EXISTS gemini_references_expiry ON gemini_references(expires)',
  )
  // One boundary everywhere: a reference whose expiry is at or before the moment a request is
  // handled has expired, and that moment is read once per request, so the sweep and the lookups
  // that follow it agree.
  const sweep = (at = clock()) =>
    Number(db.prepare('DELETE FROM gemini_references WHERE expires<=?').run(at).changes)
  const view = (row: Record<string, any>) => ({
    reference_id: String(row.id),
    sha256: String(row.sha256),
    bytes: Number(row.size),
    expires_at: new Date(Number(row.expires)).toISOString(),
  })
  // Everything from the sweep to the insert runs without yielding, so a repeat of the same image cannot race itself.
  function stage(s: Scope, body: unknown, sha256: string) {
    if (!Buffer.isBuffer(body)) return refuse(415, 'Send the image as image/png')
    if (body.length > referenceBytesMax) refuse(413, 'Reference image too large')
    if (body.length <= pngSignature.length || !body.subarray(0, 8).equals(pngSignature))
      refuse(422, 'Not a PNG image')
    if (digest(body) !== sha256) refuse(422, 'Digest mismatch')
    const at = clock()
    sweep(at)
    // A repeat is answered with the reference as it was staged: its expiry is not extended.
    const same = db
      .prepare('SELECT * FROM gemini_references WHERE actor=? AND sha256=? AND expires>?')
      .get(s.actor, sha256, at)
    if (same) {
      if (same.tenant !== s.tenant || same.conn !== s.conn) refuse(409, 'Reference staged elsewhere')
      return { created: false, reference: view(same) }
    }
    const held = db
      .prepare('SELECT count(*) AS n FROM gemini_references WHERE actor=? AND expires>?')
      .get(s.actor, at)!
    if (Number(held.n) >= referencesPerGrant) refuse(409, 'Too many staged references')
    const id = 'gref_' + randomBytes(16).toString('hex'),
      created = at,
      expires = created + referenceLifetime
    db.prepare('INSERT INTO gemini_references VALUES(?,?,?,?,?,?,?,?,?)').run(
      id,
      s.tenant,
      s.actor,
      s.conn,
      sha256,
      body.length,
      created,
      expires,
      seal(body.toString('base64'), 'gemini-reference/' + id),
    )
    return {
      created: true,
      reference: view({ id, sha256, size: body.length, expires }),
    }
  }
  // Each named image must be this grant's, on this connection, unexpired and still the bytes the agent named.
  function resolve(s: Scope, refs: { reference_id: string; sha256: string }[]): ResolvedReference[] {
    const at = clock()
    sweep(at)
    return refs.map((ref, i) => {
      const row =
        db
          .prepare(
            'SELECT * FROM gemini_references WHERE id=? AND tenant=? AND actor=? AND conn=? AND expires>?',
          )
          .get(ref.reference_id, s.tenant, s.actor, s.conn, at) ??
        refuse(403, 'Reference unavailable')
      if (row.sha256 !== ref.sha256) refuse(422, 'Reference digest mismatch')
      const base64 = String(open(String(row.content), 'gemini-reference/' + row.id))
      if (digest(Buffer.from(base64, 'base64')) !== ref.sha256) refuse(422, 'Reference digest mismatch')
      return {
        position: i + 1,
        reference_id: ref.reference_id,
        sha256: ref.sha256,
        size_bytes: Number(row.size),
        base64,
      }
    })
  }
  return { stage, resolve, sweep }
}

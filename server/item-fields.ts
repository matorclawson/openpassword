// What a vault item holds beside its one primary secret: a category, tags, and further fields. The primary secret stays in
// items.envelope, so connections, secret access and signing keys read it as before; everything here is extra.
//
// A field marked secret is sealed with the item; the others (a host name, a user name, a URL) are kept in the clear so the
// item page can show them without a reveal. Each version of the item has at most one document row, and a version without
// one uses the nearest earlier row, so an item that never had fields (every item made before this) has none and reads as a
// plain password. Restoring a version copies its document forward as a new version's, like the value itself.
import { z } from 'zod'
import type { DatabaseSync } from 'node:sqlite'

export const categories = [
  'password',
  'api_credentials',
  'login',
  'ssh_key',
  'card',
  'bank_account',
  'database',
  'server',
  'secure_note',
  'release_signing_key',
  'document',
] as const
export type Category = (typeof categories)[number]

const label = z.string().trim().min(1).max(100)
const text = z.string().max(64000)
export const field = z.object({ label, value: text, secret: z.boolean() }).strict()
export const tags = z.array(z.string().trim().min(1).max(40)).max(20)
// Together no larger than one value may be, so an item cannot grow without bound by adding fields.
export const fields = z
  .array(field)
  .max(50)
  .refine((all) => all.reduce((n, f) => n + f.value.length + f.label.length, 0) <= 128000, 'The fields are too long')

export type Field = z.infer<typeof field>
export type Doc = { tags: string[]; fields: Field[] }
const empty: Doc = { tags: [], fields: [] }

export function itemFields(
  db: DatabaseSync,
  seal: (value: unknown, context: string) => string,
  open: (envelope: string, context: string) => unknown,
) {
  db.exec(`CREATE TABLE IF NOT EXISTS item_meta(item TEXT PRIMARY KEY, category TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS item_docs(item TEXT NOT NULL, version INTEGER NOT NULL, tags TEXT NOT NULL, visible TEXT NOT NULL, secret TEXT NOT NULL, PRIMARY KEY(item,version))`)
  const row = (sql: string, ...args: (string | number)[]) =>
    db.prepare(sql).get(...args) as Record<string, any> | undefined
  const context = (item: string, version: number) => item + '/fields/' + version
  return {
    category(item: string): Category {
      const c = row('SELECT category FROM item_meta WHERE item=?', item)?.category
      return (categories as readonly string[]).includes(c) ? (c as Category) : 'password'
    },
    setCategory(item: string, category: Category) {
      // A password is the absence of a row, so choosing it removes the one there.
      if (category === 'password') db.prepare('DELETE FROM item_meta WHERE item=?').run(item)
      else db.prepare('INSERT OR REPLACE INTO item_meta VALUES(?,?)').run(item, category)
    },
    // The document in force at a version, with its secret fields opened or not.
    read(item: string, version: number, withSecrets: boolean): Doc {
      const r = row('SELECT * FROM item_docs WHERE item=? AND version<=? ORDER BY version DESC LIMIT 1', item, version)
      if (!r) return empty
      const visible = JSON.parse(String(r.visible)) as Field[]
      const secret = withSecrets ? (open(String(r.secret), context(item, Number(r.version))) as Field[]) : []
      return { tags: JSON.parse(String(r.tags)) as string[], fields: [...visible, ...secret] }
    },
    // The clear fields only, which anyone who can see the item may see.
    visible(item: string, version: number): { tags: string[]; fields: { label: string; value: string }[] } {
      const doc = this.read(item, version, false)
      return { tags: doc.tags, fields: doc.fields.map((f) => ({ label: f.label, value: f.value })) }
    },
    // The labels of the secret fields, so the page can show them masked without opening them.
    secretLabels(item: string, version: number): string[] {
      const r = row('SELECT * FROM item_docs WHERE item=? AND version<=? ORDER BY version DESC LIMIT 1', item, version)
      return r ? (open(String(r.secret), context(item, Number(r.version))) as Field[]).map((f) => f.label) : []
    },
    write(item: string, version: number, doc: Doc) {
      db.prepare('INSERT OR REPLACE INTO item_docs VALUES(?,?,?,?,?)').run(
        item,
        version,
        JSON.stringify(doc.tags),
        JSON.stringify(doc.fields.filter((f) => !f.secret)),
        seal(doc.fields.filter((f) => f.secret), context(item, version)),
      )
    },
    purge(item: string) {
      db.prepare('DELETE FROM item_docs WHERE item=?').run(item)
      db.prepare('DELETE FROM item_meta WHERE item=?').run(item)
    },
  }
}

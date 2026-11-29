// The vault's format record, read the same way by the broker and the updater. The updater and the key tools run under
// Node without a build step, so only erasable TypeScript belongs here and in what imports this.
import type { DatabaseSync } from 'node:sqlite'

export class StoreFormatError extends Error {
  readonly code: 'store_format_newer' | 'store_format_unreadable'
  constructor(code: 'store_format_newer' | 'store_format_unreadable', detail: string) {
    super(code + ': ' + detail)
    this.code = code
  }
}
const damaged = () => new StoreFormatError('store_format_unreadable', 'The vault format record is damaged.')
const whole = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1

// The recorded level, or null for a vault from before the record. Anything else under that name is damage: exactly one
// row, id 1, with a positive level, a writer and a time. A later release may add columns.
export function recordedLevel(db: DatabaseSync): number | null {
  const found = db.prepare("SELECT type FROM sqlite_master WHERE name='store_format' COLLATE NOCASE").get()
  if (!found) return null
  if (found.type !== 'table') throw damaged()
  const columns = new Set(db.prepare("SELECT name FROM pragma_table_info('store_format')").all().map((c) => c.name))
  if (!['id', 'level', 'writer', 'written'].every((name) => columns.has(name))) throw damaged()
  let rows
  try {
    rows = db.prepare('SELECT id,level,writer,written FROM store_format LIMIT 2').all()
  } catch (error) {
    // A number too large to read is damage; a locked or broken database is reported as it is.
    if ((error as NodeJS.ErrnoException).code === 'ERR_OUT_OF_RANGE') throw damaged()
    throw error
  }
  const [row] = rows
  if (rows.length !== 1 || row.id !== 1 || !whole(row.level) || !whole(row.written)) throw damaged()
  if (typeof row.writer !== 'string' || !row.writer) throw damaged()
  return row.level as number
}

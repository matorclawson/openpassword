import { z } from 'zod'

// One line of visible text.
export const username = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u, 'A username is one line of visible text')
// Names that differ only in case, or in how an accent is encoded, would read as one person. SQLite folds ASCII alone.
export const foldedName = (name: unknown) => String(name).normalize('NFC').toUpperCase().toLowerCase()

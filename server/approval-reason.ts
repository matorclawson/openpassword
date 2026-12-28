// What a request for the owner's approval must say for itself: a sentence a person can weigh. It is what the caller
// claims, so it is shown beside what would run, never instead of it.
import { Refusal } from './refusal.ts'

export const reasonHelp =
  'Say why in an English sentence: 15 to 280 characters on one line, with at least three different words.'
const placeholders = new Set(['test', 'testing', 'todo', 'none', 'null', 'reason', 'purpose', 'placeholder', 'lorem', 'ipsum', 'tbd', 'xxx'])

export function approvalReason(value: unknown) {
  // Words are counted in English letters, as ruled: a reason written only in another script is refused.
  const text = typeof value === 'string' ? value.trim() : ''
  const words = new Set((text.match(/[A-Za-z]{3,}/g) ?? []).map((word) => word.toLowerCase()))
  if (
    text.length < 15 ||
    text.length > 280 ||
    // Controls, line breaks and the marks that reorder text on screen.
    /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text) ||
    /^[{["]/.test(text) ||
    words.size < 3 ||
    [...words].filter((word) => !placeholders.has(word)).length < 2
  )
    throw new Refusal(400, 'This call waits for the owner, who needs a reason. ' + reasonHelp, 'reason_required')
  return text
}

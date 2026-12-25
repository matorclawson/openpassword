import type { Connection, Workspace } from './types'
// How operations are put to a person.
export const stamp = (n: number) =>
  new Date(n).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
// These may be allowed a number of unsent drafts a day without asking.
export const draftActions = [
  'loops.newsletter.create_campaign',
  'loops.newsletter.update_email_message',
  'hubspot.newsletter.update_draft',
]
// What a Google connection may ask Google for (server/oauth.ts oauthConfig.scope), in the order the form offers them.
export const googleScopes = [
  'drive.readonly',
  'drive.file',
  'documents',
  'presentations',
  'calendar.events',
  'gmail.readonly',
  'spreadsheets',
  'calendar.readonly',
  'youtube.readonly',
  'youtube.upload',
  'youtube',
]
// What the person is told about waiting for their approval. Reading never waits, and the two TikTok calls only read.
export const readsOnly = (a: { id: string; method: string }) =>
  a.method === 'GET' || ['tiktok.status', 'tiktok.creator_info'].includes(a.id)
// The same operations the server accepts a number of calls for.
export const budgetActions = ['gemini.image.generate', 'gemini.image.edit', 'stored_secret.reveal']
export function approvalWords(a: { id: string; method: string }, owner: boolean) {
  if (readsOnly(a)) return ''
  if (a.id.endsWith('.chat')) return 'Asks you before each one, unless you name a model below · '
  if (owner && budgetActions.includes(a.id))
    return 'Asks you before each one, unless you allow a number of calls below · '
  if (owner && draftActions.includes(a.id))
    return 'Asks you before each one, unless you allow unsent drafts below · '
  return 'Asks you before each one · '
}

// What a request from an agent starts with: the operations that only read and so never ask the owner each time.
export const readsOf = (w: Workspace, c?: Connection) =>
  c ? w.providers[c.provider].actions.filter(readsOnly).map((a) => a.id) : []

// LinkedIn's little format interprets these characters as markup.
const reserved = /[|{}@\[\]()<>#\\*_~]/g
const forbidden = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u
export const linkedinLiteralFormat = 'linkedin-literal/1'

// Says which rule refuses the commentary, or returns null when LinkedIn can receive it.
export function linkedinCommentaryProblem(value: unknown): string | null {
  if (typeof value !== 'string') return 'commentary must be text'
  // A zero-width joiner alone shows nothing, so it does not count as content.
  if (!value.replace(/[\s\u200d]/gu, '')) return 'commentary has no visible text'
  const char = value.replace(/[\n\t\u200d]/g, '').match(forbidden)?.[0]
  if (char !== undefined) {
    const point = char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')
    return `commentary contains U+${point}; only line feeds and tabs are allowed among control, format and separator characters`
  }
  const length = value.replace(reserved, '\\$&').length
  if (length > 3000) return `commentary is ${length} UTF-16 units after escaping; the limit is 3000`
  return null
}

export function linkedinCommentary(value: unknown): string | null {
  return linkedinCommentaryProblem(value) === null
    ? (value as string).replace(reserved, '\\$&')
    : null
}

export async function linkedinCreation(response: Response) {
  const id = response.headers.get('x-restli-id')
  await response.body?.cancel().catch(() => {})
  if (response.status !== 201 || !id || !/^urn:li:(?:share|ugcPost):[0-9]{1,20}$/.test(id))
    throw Error('LinkedIn creation unconfirmed')
  return { post_id: id, stage: 'created' }
}

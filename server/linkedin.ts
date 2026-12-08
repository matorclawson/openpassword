// LinkedIn's little format interprets these characters as markup.
const reserved = /[|{}@\[\]()<>#\\*_~]/g
const forbidden = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u
export const linkedinLiteralFormat = 'linkedin-literal/1'

export function linkedinCommentary(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.length > 3000 ||
    !value.trim() ||
    forbidden.test(value.replace(/[\n\t\u200d]/g, ''))
  )
    return null
  const encoded = value.replace(reserved, '\\$&')
  return encoded.length <= 3000 ? encoded : null
}

export async function linkedinCreation(response: Response) {
  const id = response.headers.get('x-restli-id')
  await response.body?.cancel().catch(() => {})
  if (response.status !== 201 || !id || !/^urn:li:(?:share|ugcPost):[0-9]{1,20}$/.test(id))
    throw Error('LinkedIn creation unconfirmed')
  return { post_id: id, stage: 'created' }
}

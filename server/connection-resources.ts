// What a connection may reach, as its manager edits it. A list is checked for its service before it is stored, so a
// mistake is named now rather than found when an agent's request is refused.
import { hiddenCharacters } from '../packages/connectors/plain-text.ts'
import { templateResource, whatsappNumber } from '../packages/connectors/connector-sends.ts'

// The reason a list cannot be stored for this service, or null when it can.
export function resourceProblem(provider: string, resources: string[]): string | null {
  if (new Set(resources).size !== resources.length) return 'An entry is listed twice'
  if (provider === 'twilio') {
    const senders = resources.filter((v) => whatsappNumber.safeParse(v).success)
    if (senders.length !== 1) return 'Give exactly one WhatsApp sender, as whatsapp:+ and the number'
    for (const value of resources) {
      if (value === senders[0]) continue
      const match = templateResource.exec(value)
      if (!match || hiddenCharacters(match[2] ?? ''))
        return (
          'Not a sender or a template: ' +
          JSON.stringify(value.slice(0, 60)) +
          '. List a template as template:, its content SID in lower case, and optionally = and a name'
        )
    }
  }
  if (provider === 'telegram')
    for (const value of resources)
      if (!/^-?\d{1,16}$/.test(value) || Math.abs(Number(value)) > 1e15)
        return 'Not a Telegram chat ID: ' + JSON.stringify(value.slice(0, 60))
  return null
}

// How the list changed, in counts: the entries themselves can be phone numbers, so activity does not repeat them.
export function resourceChange(before: string[], after: string[]) {
  const added = after.filter((v) => !before.includes(v)).length,
    removed = before.filter((v) => !after.includes(v)).length
  return { added, removed }
}

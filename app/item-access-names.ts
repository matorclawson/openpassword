// How long an agent may get the key at a time. "Signing only" is the release-signing rule: one use at a time, each one asked.
export const lengths = [
  { id: '1', label: '1h', hours: 1 },
  { id: '8', label: '8h', hours: 8 },
  { id: '24', label: '24h', hours: 24 },
  { id: '168', label: '7d', hours: 168 },
  { id: 'signing', label: 'Signing only', hours: 0 },
] as const

// The name an agent asks for, from the item's title: letters, digits and dashes.
export const askName = (title: string) =>
  title
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100) || 'key'

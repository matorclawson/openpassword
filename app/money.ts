// The broker keeps amounts in millionths of a US dollar. People type and read dollars.
export const dollars = (micro: number) =>
  (micro / 1e6).toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 6,
  })

// The broker's own ranges: a limit above nothing and up to a million dollars, a price up to a thousand dollars a
// million tokens.
export function budgetMicro(typed: string) {
  const micro = microDollars(typed)
  if (micro <= 0 || micro > 1e12)
    throw Error('A spending limit is more than $0 and at most $1,000,000.')
  return micro
}
export function rateMicro(typed: string) {
  const micro = microDollars(typed)
  if (micro > 1e9) throw Error('A price is at most $1,000 per million tokens.')
  return micro
}

// Exact conversion of a typed amount, without passing through a fraction.
export function microDollars(typed: string) {
  const m = /^(\d{0,9})(?:\.(\d{0,6}))?$/.exec(typed.trim())
  if (!m || !(m[1] || m[2])) throw Error('Enter an amount in dollars, with at most six decimals.')
  return Number(m[1] || '0') * 1e6 + Number((m[2] ?? '').padEnd(6, '0'))
}

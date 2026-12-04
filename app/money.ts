// The broker keeps amounts in millionths of a US dollar. People type and read dollars.
export const dollars = (micro: number) =>
  (micro / 1e6).toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 6,
  })

// Exact conversion of a typed amount, without passing through a fraction.
export function microDollars(typed: string) {
  const m = /^(\d{0,9})(?:\.(\d{0,6}))?$/.exec(typed.trim())
  if (!m || !(m[1] || m[2])) throw Error('Enter an amount in dollars, with at most six decimals.')
  return Number(m[1] || '0') * 1e6 + Number((m[2] ?? '').padEnd(6, '0'))
}

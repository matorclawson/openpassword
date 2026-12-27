// What a connected service's tools cost, by the service's host. A tool is priced only when its cost does not depend on
// an argument; a call with any argument the rule does not name has no price, and asks the owner.
export type Rule = { credits: number; neutral: string[] }
export type Table = { source: string; as_of: string; microusd_per_credit: number; tools: Record<string, Rule> }

export const tables: Record<string, Table> = {
  // Recraft's MCP server spends subscription credits. Its docs price actions, not tool names, so each tool below is
  // matched to the action of the same name; they state no USD value of a credit, so the default is the dearest top-up
  // pack (200 credits for $3). Generation and editing multiply by the model, whose argument values are not documented.
  'mcp.recraft.ai': {
    source: 'https://www.recraft.ai/docs/plans-and-billing/credits.md',
    as_of: '2026-12-27',
    microusd_per_credit: 15000,
    tools: {
      vectorize_image: { credits: 1, neutral: ['image'] },
      remove_background: { credits: 1, neutral: ['image'] },
      crisp_upscale: { credits: 1, neutral: ['image'] },
      erase_region: { credits: 1, neutral: ['image', 'mask'] },
      // Reads and the upload address: no action on the price list.
      request_upload_url: { credits: 0, neutral: [] },
      get_user: { credits: 0, neutral: [] },
      subscription_plans: { credits: 0, neutral: [] },
      list_styles: { credits: 0, neutral: [] },
      list_basic_styles: { credits: 0, neutral: [] },
    },
  },
}

// A table this old prices nothing until someone confirms it again.
export const STALE_AFTER = 90 * 86400000

export type Quote = { amount: number; credits: number; rate: number; priced: string }

// The most this call can cost, or null when that cannot be said.
export function quote(url: string, tool: string, args: Record<string, unknown>, rate: number | undefined, now: number): Quote | null {
  const host = new URL(url).host
  const table = Object.hasOwn(tables, host) ? tables[host] : undefined
  const rule = table && Object.hasOwn(table.tools, tool) ? table.tools[tool] : undefined
  if (!table || !rule || !(now - Date.parse(table.as_of) <= STALE_AFTER)) return null
  if (Object.keys(args).some((a) => !rule.neutral.includes(a))) return null
  const per = rate ?? table.microusd_per_credit
  const amount = rule.credits * per
  return Number.isSafeInteger(amount) ? { amount, credits: rule.credits, rate: per, priced: host + ' ' + table.as_of } : null
}

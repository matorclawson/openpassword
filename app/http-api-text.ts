// An HTTP API's rules as the owner types them: one call a line, `METHOD /path`, in the box for what happens to it.
export type Rule = { method: string; path: string; mode: 'allow' | 'ask' }

export const ruleText = (rules: Rule[], mode: Rule['mode']) =>
  rules
    .filter((rule) => rule.mode === mode)
    .map((rule) => rule.method + ' ' + rule.path)
    .join('\n')

export function parseRules(allow: string, ask: string): Rule[] {
  return (
    [
      [allow, 'allow'],
      [ask, 'ask'],
    ] as const
  ).flatMap(([text, mode]) =>
    text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [method, path, extra] = line.split(/\s+/)
        if (!path || extra) throw new Error('Write each call as METHOD /path: ' + line)
        return { method: method.toUpperCase(), path, mode }
      }),
  )
}

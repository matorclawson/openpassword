// A tool call's parameters as rows of name and value. Everything that will be sent is here; the exact payload is one
// click away.
import type { ReactNode } from 'react'

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

function shown(value: unknown, depth: number): ReactNode {
  if (typeof value === 'string') return value === '' ? <em>empty text</em> : <bdi>{value}</bdi>
  if (value === null || typeof value !== 'object') return <code>{String(value)}</code>
  // Past a few levels the rows would be narrower than the text in them.
  if (depth > 3) return <code>{JSON.stringify(value)}</code>
  if (Array.isArray(value))
    return value.length ? (
      <ol>
        {value.map((item, at) => (
          <li key={at}>{shown(item, depth + 1)}</li>
        ))}
      </ol>
    ) : (
      <em>empty list</em>
    )
  return Object.keys(value).length ? rows(Object.entries(value), depth + 1) : <em>empty object</em>
}

const rows = (entries: [string, unknown][], depth: number) => (
  <dl className="arguments">
    {entries.map(([name, value]) => (
      <div key={name}>
        <dt>
          <bdi>{name}</bdi>
        </dt>
        <dd>{shown(value, depth)}</dd>
      </div>
    ))}
  </dl>
)

export function ToolArguments({ value, reason }: { value: unknown; reason?: string }) {
  if (!isObject(value)) return <pre>{JSON.stringify(value, null, 2)}</pre>
  // A parameter that only repeats the reason above is left out. One that says anything else is sent, so it is shown.
  const entries = Object.entries(value).filter(
    ([name, said]) => !(name === 'reason' && typeof said === 'string' && said.trim() === reason),
  )
  return (
    <>
      {entries.length ? rows(entries, 0) : <p className="quiet">No additional parameters</p>}
      {Object.keys(value).length > 0 && (
        <details>
          <summary>Raw payload</summary>
          <pre>{JSON.stringify(value, null, 2)}</pre>
        </details>
      )}
    </>
  )
}

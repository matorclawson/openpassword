'use client'
import { useState } from 'react'

// A value a person copies rather than types: on its own line in a monospace box, with a Copy button that confirms.
// Every code, token, address or command the console offers for copying renders through this.
export function CopyableValue({
  value,
  what,
  multiline = false,
}: {
  value: string
  what: string
  multiline?: boolean
}) {
  const [state, S] = useState<'idle' | 'copied' | 'failed'>('idle')
  return (
    <div className="copyable">
      {multiline ? (
        <pre className="setupCommand">{value}</pre>
      ) : (
        <code className="setupCommand">{value}</code>
      )}
      <button
        type="button"
        onClick={() =>
          navigator.clipboard.writeText(value).then(
            () => S('copied'),
            () => S('failed'),
          )
        }
      >
        {state === 'copied'
          ? 'Copied'
          : state === 'failed'
            ? 'Copy did not work: select it'
            : 'Copy ' + what}
      </button>
    </div>
  )
}

'use client'
import { useState } from 'react'

// A value a person copies rather than types: on its own line in a monospace box, with a Copy button that confirms.
// Every code, token, address or command the console offers for copying renders through this.
type Props = { value: string; what: string; multiline?: boolean }

// Keyed by the value, so a new value never shows the previous one's "Copied".
export function CopyableValue(props: Props) {
  return <Copyable key={props.value} {...props} />
}

function Copyable({ value, what, multiline = false }: Props) {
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
        onClick={() => {
          // Without the Clipboard API (an insecure origin, an older browser) say so instead of doing nothing.
          if (!navigator.clipboard?.writeText) return S('failed')
          navigator.clipboard.writeText(value).then(
            () => S('copied'),
            () => S('failed'),
          )
        }}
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

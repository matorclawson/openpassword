'use client'
import { useState, type FocusEvent } from 'react'

// A value a person copies rather than types: on its own line in a monospace box, with a Copy button that confirms.
// Every code, token, address or command the console offers for copying renders through this.
type Props = {
  value: string
  what: string
  multiline?: boolean
  // A secret shown as dots until asked for; this text names the field for screen readers.
  masked?: string
}

// Keyed by the value, so a new value never shows the previous one's "Copied".
export function CopyableValue(props: Props) {
  return <Copyable key={props.value} {...props} />
}

// Focusing the value selects all of it, so it can be copied by keyboard when the Copy button cannot.
const selectAll = (e: FocusEvent<HTMLElement>) =>
  window.getSelection()?.selectAllChildren(e.currentTarget)

function Copyable({ value, what, multiline = false, masked }: Props) {
  const [state, S] = useState<'idle' | 'copied' | 'failed'>('idle'),
    [shown, H] = useState(false)
  return (
    <div className="copyable">
      {masked ? (
        <input
          className="setupCommand"
          aria-label={masked}
          readOnly
          type={shown ? 'text' : 'password'}
          value={value}
          autoComplete="off"
          onFocus={(e) => e.target.select()}
        />
      ) : multiline ? (
        <pre className="setupCommand" tabIndex={0} onFocus={selectAll}>
          {value}
        </pre>
      ) : (
        <code className="setupCommand" tabIndex={0} onFocus={selectAll}>
          {value}
        </code>
      )}
      {masked && (
        <button type="button" onClick={() => H(!shown)}>
          {(shown ? 'Hide ' : 'Show ') + what}
        </button>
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

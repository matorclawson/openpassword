'use client'
import { useState } from 'react'
import { MoreHorizontal } from 'lucide-react'
export function ExpiryField({
  label,
  name,
  initial,
}: {
  label: string
  name: string
  initial?: number | null
}) {
  const format = (value: number) => new Date(value).toISOString().slice(0, -1)
  const [value, setValue] = useState(initial ? format(initial) : '')
  return (
    <div>
      <label>
        {label}, UTC (Optional)
        <input
          type="datetime-local"
          step="any"
          name={name}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      </label>
      <button type="button" onClick={() => setValue(format(Date.now() + 7 * 86400000))}>
        In 7 days
      </button>
      {value && (
        <button type="button" onClick={() => setValue('')}>
          No expiry
        </button>
      )}
    </div>
  )
}
// The product's emblem: a key, its bit cut in two steps.
function Emblem() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
      <circle cx="7" cy="12" r="4" />
      <path d="M11 12h10M17 12v4M21 12v3" />
    </svg>
  )
}
export function Brand({ home = false }: { home?: boolean }) {
  const mark = (
    <>
      <span>
        <Emblem />
      </span>
      OpenPassword
    </>
  )
  return home ? (
    <a className="brand" href="/vault" aria-label="OpenPassword vault">
      {mark}
    </a>
  ) : (
    <div className="brand">{mark}</div>
  )
}

export function actionButton(text: string, fn: () => void) {
  return (
    <button type="button" onClick={fn}>
      {text}
    </button>
  )
}
// One way to revoke (usability rule 9): the same quiet row control on connections, agent access and members, named for
// what it revokes, then the same confirmation, which says what stops.
export function RevokeButton({ id, label, show }: { id: string; label: string; show: (modal: string, id?: string) => void }) {
  return (
    <button type="button" className="quietRow" title="Revoke access" aria-label={'Revoke access for ' + label} onClick={() => show('revoke', id)}>
      <MoreHorizontal size={16} aria-hidden="true" />
    </button>
  )
}

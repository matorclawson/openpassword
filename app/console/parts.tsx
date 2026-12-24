'use client'
import { useState } from 'react'
import { Vault } from 'lucide-react'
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
export function Brand({ home = false }: { home?: boolean }) {
  const mark = (
    <>
      <span>
        <Vault size={26} />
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
// One way to revoke (usability rule 9): the same button on connections, agent access and members, named for what it
// revokes, then the same confirmation, which says what stops.
export function RevokeButton({ id, label, show }: { id: string; label: string; show: (modal: string, id?: string) => void }) {
  return (
    <button type="button" aria-label={'Revoke access for ' + label} onClick={() => show('revoke', id)}>
      Revoke access
    </button>
  )
}

'use client'
// Who is signed in, at the foot of the rail, with the one action on that session.
import { useEffect, useState } from 'react'
import { LogOut } from 'lucide-react'
import { request } from './api'

export function Identity({ role, tenant, lock }: { role: string; tenant: string; lock: () => void }) {
  const [username, set] = useState('')
  useEffect(() => {
    let current = true
    request('profile').then(
      (profile) => current && set(profile.username ?? ''),
      () => {},
    )
    return () => {
      current = false
    }
  }, [tenant])
  const held = role.charAt(0).toUpperCase() + role.slice(1)
  const name = username || (role === 'owner' ? 'Administrator' : 'Member')
  const monogram = name
    .split(/[\s._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join('')
    .toUpperCase()
  return (
    <div className="identity">
      <span className="monogram" aria-hidden="true">
        {monogram}
      </span>
      <span className="who">
        <strong>{name}</strong>
        <small>{held}</small>
      </span>
      <button type="button" className="signout" aria-label="Lock workspace" title="Lock workspace" onClick={lock}>
        <LogOut size={15} />
      </button>
    </div>
  )
}

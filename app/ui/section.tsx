'use client'
// A screen with a heading, its one creating action, and a searchable panel.
import type { ReactNode } from 'react'
import { Plus, Search } from 'lucide-react'
import { useConsole } from '../console/context'

export function Section({
  above,
  below,
  searchable = true,
  children,
}: {
  above?: ReactNode
  below?: ReactNode
  searchable?: boolean
  children: ReactNode
}) {
  const { tab, creation, busy, active, error, modal, q, Q, search } = useConsole()
  return (
    <>
      <div className="heading">
        <div>
          <h1>{tab === 'Workspace' ? 'General' : tab}</h1>
          <p>
            {
              (
                {
                  Usage: 'Review API requests, billed units and estimated spend.',
                  'Agent access':
                    'Let an agent use one service account, only for the actions you pick, until a date.',
                  Approvals: 'Review the exact request before a provider write.',
                  'Vault items': 'Store shared passwords and secure notes.',
                  Workspace: 'How people can sign in, and what models have cost.',
                  Security: 'Your passkeys and password, and the switches that pause agents.',
                  Applications: 'Other apps that use this workspace to sign people in.',
                  Activity: 'Inspect recent access decisions and provider activity.',
                } as Partial<Record<typeof tab, string>>
              )[tab]
            }
          </p>
        </div>
        {creation && (
          <button
            className="primary"
            disabled={busy || (tab === 'Agent access' && !active.length)}
            onClick={creation[1]}
          >
            <Plus size={17} />
            {creation[0]}
          </button>
        )}
      </div>
      {error && !modal && error}
      {above}
      <section className="panel">
        {searchable && tab !== 'Usage' && (
          <div className="toolbar searchOnly">
            <label className="search">
              <Search size={15} />
              <input
                ref={search}
                aria-label={'Search ' + tab}
                value={q}
                onChange={(e) => Q(e.target.value)}
                placeholder={'Search ' + tab.toLowerCase()}
              />
              <kbd>/</kbd>
            </label>
          </div>
        )}
        {children}
      </section>
      {below}
    </>
  )
}

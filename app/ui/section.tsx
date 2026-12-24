'use client'
// A screen with a heading, its one creating action, and a searchable panel.
import type { ReactNode } from 'react'
import { Command, Plus, Search } from 'lucide-react'
import { useConsole } from '../console/context'

export function Section({
  above,
  below,
  children,
}: {
  above?: ReactNode
  below?: ReactNode
  children: ReactNode
}) {
  const { tab, creation, busy, active, error, modal, q, Q, search } = useConsole()
  return (
    <>
      <div className="heading">
        <div>
          <h1>{tab}</h1>
          <p>
            {
              (
                {
                  Consumption: 'Review API requests, billed units and estimated spend.',
                  Connections: 'Manage the accounts your people and agents can use.',
                  Integrations: 'Explore providers and the operations each connection supports.',
                  'Agent access':
                    'Let an agent use one service account, only for the actions you pick, until a date.',
                  Approvals: 'Review the exact request before a provider write.',
                  'Vault items': 'Store shared passwords and secure notes.',
                  Workspace: 'Your sign-in, the people and computers here, and the pause switches.',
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
        <div className="toolbar">
          <h2>
            {(
              {
                Connections: 'Credential vault',
                Integrations: 'Provider directory',
                'Agent access': 'Agent access',
                Approvals: 'Review queue',
                Workspace: 'Workspace settings',
                Consumption: 'Usage report',
              } as Partial<Record<typeof tab, string>>
            )[tab] ?? 'Recent events'}
          </h2>
          {tab !== 'Consumption' && (
            <label className="search">
              <Search size={15} />
              <input
                ref={search}
                aria-label={'Search ' + tab}
                value={q}
                onChange={(e) => Q(e.target.value)}
                placeholder="Search…"
              />
              <Command size={12} />K
            </label>
          )}
        </div>
        {children}
      </section>
      {below}
    </>
  )
}

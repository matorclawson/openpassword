'use client'
// The vault's items, and what agents can reach through each.
import { AccountDetail, AccountRow } from '../accounts'
import { useConsole } from '../console/context'
import { AgentLinks, grantState } from '../console/grants'
import { request } from '../console/api'
import { VaultReader } from '../vault-reader'

export function VaultScreen() {
  const { w, pathname, revision, name, show, startGrant, setSourceItem, error, modal, said, load } = useConsole()
  return (
    <>
      {error && !modal && error}
      <VaultReader
        key={w.tenant}
        path={pathname}
        workspace={name || w.tenant}
        role={w.role}
        revision={revision}
        request={request}
        answered={async (text) => {
          said(text)
          await load()
        }}
        open={show}
        providers={w.providers}
        agents={w.grants.filter((g) => grantState(w, g) === 'Active' && g.host)}
        accounts={w.connections}
        accountSearchText={(c) =>
          [c.label, c.identity, w.providers[c.provider]?.name, c.vault_item?.title].join(' ')
        }
        accountRow={(c, current) => <AccountRow w={w} c={c} current={current} />}
        accountPage={(c) => <AccountDetail w={w} c={c} show={show} give={startGrant} />}
        relationships={(item) => {
          const linked = w.connections.filter((c) => c.vault_item?.id === item.id)
          return (
            <div className="accessMap">
              <h3>Through a provider account</h3>
              {linked.length ? (
                linked.map((c) => (
                  <div key={c.id}>
                    <a href={'/vault/' + c.id}>{c.label}</a>
                    <small>{w.providers[c.provider].name} connection</small>
                    <AgentLinks w={w} c={c} />
                  </div>
                ))
              ) : (
                <p>No visible provider connections use this item.</p>
              )}
              {w.role !== 'viewer' && (
                <button
                  onClick={() => {
                    show('connection', Object.keys(w.providers)[0])
                    setSourceItem(item)
                  }}
                >
                  Use for a provider connection
                </button>
              )}
            </div>
          )
        }}
      />
    </>
  )
}

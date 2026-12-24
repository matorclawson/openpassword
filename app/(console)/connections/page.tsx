'use client'
import { RemoteMcp } from '../../remote-mcp'
import { request } from '../../console/api'
import { useConsole } from '../../console/context'
import { grantState } from '../../console/grants'
import { ConnectionList, ConnectionMetrics } from '../../screens/connections'
import { Section } from '../../ui/section'

export default function Page() {
  const { w, list, active, q, show, startGrant, go } = useConsole()
  return (
    <Section
      above={<ConnectionMetrics {...{ w, active }} />}
      below={
        w.role === 'owner' && (
          <RemoteMcp
            key={w.tenant}
            request={request}
            agents={w.grants.filter((g) => grantState(w, g) === 'Active' && g.host)}
          />
        )
      }
    >
      <ConnectionList {...{ w, list, active, q, show, startGrant }} browse={() => go('Integrations')} />
    </Section>
  )
}

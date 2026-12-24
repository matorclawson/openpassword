'use client'
import { useConsole } from '../../console/context'
import { ConnectionList, ConnectionMetrics } from '../../screens/connections'
import { Section } from '../../ui/section'

export default function Page() {
  const { w, list, active, q, show, startGrant, go } = useConsole()
  return (
    <Section
      above={<ConnectionMetrics {...{ w, active }} />}
    >
      <ConnectionList {...{ w, list, active, q, show, startGrant }} browse={() => go('Integrations')} />
    </Section>
  )
}

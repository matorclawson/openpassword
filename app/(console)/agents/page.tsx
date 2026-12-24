'use client'
import { useConsole } from '../../console/context'
import { AgentAccessList, AgentAccessNotices } from '../../screens/agent-access'
import { Section } from '../../ui/section'

export default function Page() {
  const { w, active, expired, pathname, show, includes } = useConsole()
  return (
    <Section above={<AgentAccessNotices {...{ w, active, expired, pathname, show }} />}>
      <AgentAccessList {...{ w, active, includes, show }} />
    </Section>
  )
}

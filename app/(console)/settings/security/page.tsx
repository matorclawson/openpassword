'use client'
import { PrivateVault } from '../../../private-vault'
import { request } from '../../../console/api'
import { useConsole } from '../../../console/context'
import { WorkspaceSettings } from '../../../screens/workspace-settings'
import { Section } from '../../../ui/section'

export default function Page() {
  const { w, revision, load, show, work, includes } = useConsole()
  return (
    <Section searchable={false}>
      <WorkspaceSettings key={w.tenant} section="security" {...{ w, revision, load, show, work, includes }} />
      <PrivateVault key={'private:' + w.tenant} request={request} />
    </Section>
  )
}

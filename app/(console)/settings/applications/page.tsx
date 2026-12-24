'use client'
import { useConsole } from '../../../console/context'
import { WorkspaceSettings } from '../../../screens/workspace-settings'
import { Section } from '../../../ui/section'

export default function Page() {
  const { w, revision, load, show, work, includes } = useConsole()
  return (
    <Section>
      <WorkspaceSettings key={w.tenant} section="applications" {...{ w, revision, load, show, work, includes }} />
    </Section>
  )
}

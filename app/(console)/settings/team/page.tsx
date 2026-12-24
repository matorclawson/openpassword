'use client'
import { TeamOverview } from '../../../team-overview'
import { request } from '../../../console/api'
import { useConsole } from '../../../console/context'
import { VaultScreen } from '../../../screens/vault'

export default function Page() {
  const { w, name, revision, show } = useConsole()
  // Only the owner has a team overview; anyone else gets the vault.
  if (w.role !== 'owner') return <VaultScreen />
  return (
    <TeamOverview
      key={w.tenant}
      name={name || w.tenant}
      members={w.members}
      revision={revision}
      request={request}
      open={show}
    />
  )
}

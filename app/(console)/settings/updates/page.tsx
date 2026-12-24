'use client'
import { UpdatesPanel } from '../../../updates-panel'
import { request } from '../../../console/api'
import { useConsole } from '../../../console/context'

export default function Page() {
  const { w } = useConsole()
  return <UpdatesPanel key={w.tenant} request={request} owner={w.role === 'owner'} />
}

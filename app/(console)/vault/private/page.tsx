'use client'
import { PrivateVault } from '../../../private-vault'
import { request } from '../../../console/api'
import { useConsole } from '../../../console/context'

export default function Page() {
  const { w } = useConsole()
  return <PrivateVault key={w.tenant} providers={w.providers} request={request} />
}

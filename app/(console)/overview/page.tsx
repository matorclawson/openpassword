'use client'
import { useConsole } from '../../console/context'
import { Overview } from '../../screens/overview'

export default function OverviewPage() {
  const { w } = useConsole()
  return <Overview key={w.tenant} />
}

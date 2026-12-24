'use client'
import { useConsole } from '../../console/context'
import { ActivityScreen } from '../../screens/activity'
import { Section } from '../../ui/section'

export default function Page() {
  const { w, q, describe, load, canNotify, notify } = useConsole()
  return (
    <Section>
      <ActivityScreen {...{ w, q, describe, load, canNotify, notify }} />
    </Section>
  )
}

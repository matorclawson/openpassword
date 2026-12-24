'use client'
import { useConsole } from '../../console/context'
import { ActivityScreen } from '../../screens/activity'
import { Section } from '../../ui/section'

export default function Page() {
  const { w, q, describe, load, depositCard, approvalCard, canNotify, notify, give, go } = useConsole()
  return (
    <Section>
      <ActivityScreen
        {...{ w, q, describe, load, depositCard, approvalCard, canNotify, notify, give }}
        review={() => go('Approvals')}
      />
    </Section>
  )
}

'use client'
import { useConsole } from '../../console/context'
import { Approvals } from '../../screens/approvals'
import { Section } from '../../ui/section'

export default function Page() {
  const { w, linked, given, busy, work, load, includes, depositCard, approvalCard, give, said } = useConsole()
  return (
    <Section>
      <Approvals {...{ w, linked, given, busy, work, load, includes, depositCard, approvalCard, give, said }} />
    </Section>
  )
}

'use client'
import { Consumption } from '../../../consumption'
import { request } from '../../../console/api'
import { useConsole } from '../../../console/context'
import { Section } from '../../../ui/section'

export default function Page() {
  const { w } = useConsole()
  return (
    <Section>
      <Consumption key={w.tenant} request={request} />
    </Section>
  )
}

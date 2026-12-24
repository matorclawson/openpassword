'use client'
import { ProviderDirectory } from '../../provider-directory'
import { useConsole } from '../../console/context'
import { Section } from '../../ui/section'

export default function Page() {
  const { w, q, show } = useConsole()
  return (
    <Section>
      <ProviderDirectory providers={w.providers} query={q} open={(id) => show('provider', id)} />
    </Section>
  )
}

'use client'
import { useParams } from 'next/navigation'
import { BundlePage } from '../../../bundle-page'
import { request } from '../../../console/api'
import { useConsole } from '../../../console/context'

export default function Page() {
  const { w, revision, busy, work, load, show, error, modal } = useConsole()
  const { id } = useParams<{ id: string }>()
  return (
    <>
      {error && !modal && error}
      <BundlePage
        key={w.tenant + '/' + id}
        {...{ id, revision, busy, request, work }}
        providers={w.providers}
        reload={load}
        addKey={(provider) => show('connection', provider)}
      />
    </>
  )
}

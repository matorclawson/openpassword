'use client'
import { useParams } from 'next/navigation'
import { HostRequestPage } from '../../../../host-request-page'
import { request } from '../../../../console/api'
import { useConsole } from '../../../../console/context'

export default function Page() {
  const { w, busy, work, error, modal } = useConsole()
  const { id } = useParams<{ id: string }>()
  return (
    <>
      {error && !modal && error}
      <HostRequestPage key={w.tenant + '/' + id} {...{ id, busy, request, work }} />
    </>
  )
}

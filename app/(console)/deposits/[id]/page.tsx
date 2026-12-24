'use client'
import { useParams } from 'next/navigation'
import { DepositPage } from '../../../deposit-page'
import { request } from '../../../console/api'
import { useConsole } from '../../../console/context'

export default function Page() {
  const { w, revision, busy, work, load, error, modal } = useConsole()
  const { id } = useParams<{ id: string }>()
  return (
    <>
      {error && !modal && error}
      <DepositPage key={w.tenant + '/' + id} {...{ id, revision, busy, request, work }} reload={load} />
    </>
  )
}

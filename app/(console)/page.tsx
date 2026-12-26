'use client'
import { useRouter } from 'next/navigation'
import { useEffect } from 'react'

// The front page is Activity; a query a sign-in came back with goes along.
export default function FrontPage() {
  const router = useRouter()
  useEffect(() => router.replace('/activity' + location.search), [router])
  return null
}

'use client'
import { useRouter } from 'next/navigation'
import { useEffect } from 'react'

// The sign-in page's own address. The console shows sign-in here to anyone not signed in; this is what someone who is
// signed in gets: the front page.
export default function LoginPage() {
  const router = useRouter()
  useEffect(() => router.replace('/activity' + location.search), [router])
  return null
}

'use client'
import { useEffect, useState } from 'react'
import { deviceName } from './device-name'
import { usePasskey } from './passkeys-client'

type Request = (path: string, body?: unknown, method?: string) => Promise<any>
export type Attempt = { id: string; options: unknown }
// Set by "Not now"; cleared at every sign-out, so the offer returns with the next sign-in.
export const laterKey = 'openpassword.fingerprint-later'

export async function hasReader() {
  try {
    return !!(await window.PublicKeyCredential?.isUserVerifyingPlatformAuthenticatorAvailable())
  } catch {
    return false
  }
}

export const beginPasskey = async (request: Request): Promise<Attempt> =>
  request('profile/passkeys/begin', { builtIn: await hasReader() })

export async function finishPasskey(request: Request, attempt: Attempt) {
  const response = await usePasskey(attempt.options, true)
  await request('profile/passkeys/finish', {
    id: attempt.id,
    label: deviceName(navigator.userAgent),
    response,
  })
}

export function passkeyProblem(error: unknown) {
  const name = (error as Error).name
  if (name === 'InvalidStateError') return 'This device is already set up.'
  if (name === 'NotAllowedError' || name === 'AbortError') return 'That did not finish. Try again.'
  return (error as Error).message
}

// Signing in again with a connected account, when the last sign-in is too old to vouch for a first passkey.
export async function confirmedProvider(request: Request) {
  const profile = await request('profile')
  return profile.providers.find((p: { linked: number }) => p.linked)?.provider as string | undefined
}
export async function confirmSignIn(request: Request, provider: string) {
  location.assign(
    (await request('auth/' + provider + '/start', { link: false, confirm: true })).url,
  )
}
export const providerNames: Record<string, string> = {
  google: 'Google',
  github: 'GitHub',
  apple: 'Apple',
}

// Shown after a sign-in while the profile has no passkey, on a device that can read a fingerprint.
export function FingerprintOffer({ request, done }: { request: Request; done: () => void }) {
  const [offer, setOffer] = useState<{ recent: boolean; provider?: string }>()
  const [finished, setFinished] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    async function look() {
      if (sessionStorage.getItem(laterKey) || !(await hasReader())) return
      if ((await request('profile/passkeys')).length) return
      const { recent } = await request('profile/passkeys/ready')
      const provider = recent ? undefined : await confirmedProvider(request)
      if (alive) setOffer({ recent, provider })
    }
    // Only an offer: the page works without it, and How you sign in has the same button.
    look().catch(() => {})
    return () => {
      alive = false
    }
  }, [request])
  if (!offer) return null
  function dismiss() {
    sessionStorage.setItem(laterKey, '1')
    setOffer(undefined)
  }
  async function setUp() {
    setBusy(true)
    setError('')
    try {
      if (!offer!.recent) return await confirmSignIn(request, offer!.provider!)
      await finishPasskey(request, await beginPasskey(request))
      setFinished(true)
    } catch (e) {
      setError(passkeyProblem(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="fingerprintOffer" role="dialog" aria-modal="true" aria-label="Fingerprint">
      <section className="loginForm">
        {finished ? (
          <>
            <h1>Done</h1>
            <p>Next time choose “Sign in with fingerprint”.</p>
            <button
              className="primary"
              onClick={() => {
                setOffer(undefined)
                done()
              }}
            >
              Continue
            </button>
          </>
        ) : (
          <>
            <h1>Sign in with your fingerprint next time</h1>
            <p>
              Safer than a password: nothing to remember, nothing to steal. Your device may use your
              face or screen lock instead, and calls this a passkey.
            </p>
            {offer.recent || offer.provider ? (
              <button className="primary" disabled={busy} onClick={setUp}>
                {offer.recent
                  ? 'Set up fingerprint'
                  : 'Confirm with ' + providerNames[offer.provider!] + ' and set up fingerprint'}
              </button>
            ) : (
              <p>Lock the workspace and sign in again, then set it up.</p>
            )}
            <button type="button" className="quietLink" onClick={dismiss}>
              Not now
            </button>
          </>
        )}
        {error && <p role="alert">{error}</p>}
      </section>
    </div>
  )
}

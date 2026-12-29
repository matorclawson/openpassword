'use client'
// Connecting an application with op-app-handshake/v1: the owner copies one token into the app, then checks the address
// and code it claimed before approving. Only public applications are offered by name.
import { useEffect, useRef, useState } from 'react'
import { request } from './console/api'
import { CopyableValue } from './copyable'

export const presets = ['OpenAgentInbox', 'OpenDynamics', 'Nonlinear', 'HarnessDoctor']

type Claim = { app_name: string; redirect_uri: string; code: string }
type Step =
  | { at: 'start' }
  | { at: 'invited'; id: string; token: string }
  | { at: 'claimed'; id: string; claim: Claim }
  | { at: 'approved' | 'ended' }

export function ConnectApplication({
  name,
  close,
  connected,
}: {
  name?: string
  close: () => void
  connected: () => Promise<unknown>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [step, setStep] = useState<Step>({ at: 'start' })
  const [local, setLocal] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  useEffect(() => dialog.current?.showModal(), [])

  // Ask until an application has claimed the invite. An invite left unapproved ends by itself.
  const waiting = step.at === 'invited' ? step : undefined
  useEffect(() => {
    if (!waiting) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const ask = async () => {
      try {
        const answer = await request('admin/pairings/' + waiting.id)
        if (stopped) return
        setError('')
        if (answer.state === 'claimed') return setStep({ at: 'claimed', id: waiting.id, claim: answer })
      } catch (x) {
        if (stopped) return
        if ((x as { status?: number }).status === 404) return setStep({ at: 'ended' })
        setError((x as Error).message)
      }
      timer = setTimeout(ask, 2000)
    }
    timer = setTimeout(ask, 2000)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [waiting?.id])

  const act = async (f: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await f()
    } catch (x) {
      setError((x as Error).message)
    }
    setBusy(false)
  }
  const invite = () =>
    act(async () => {
      const made = await request('admin/pairings', { local })
      setStep({ at: 'invited', id: made.id, token: made.token })
    })
  const approve = (id: string, code: string) =>
    act(async () => {
      await request('admin/pairings/' + id + '/approve', { code })
      setStep({ at: 'approved' })
      await connected()
    })

  // Leaving before the application has finished revokes the invite, so a copied token stops working. While a token is
  // being made or approved the dialog stays, so that it can say what happened.
  const cancel = () => {
    if (busy) return
    if (step.at !== 'invited' && step.at !== 'claimed') return close()
    const { id } = step
    void act(async () => {
      try {
        await request('admin/pairings/' + id, undefined, 'DELETE')
      } catch (x) {
        if ((x as { status?: number }).status !== 404) throw x
      }
      close()
    })
  }

  const title = 'Connect ' + (name ?? 'another app')
  const app = name ?? 'the app'
  // Escape is taken at the key: a browser may close a dialog on a second Escape whatever the cancel event says.
  return (
    <dialog
      ref={dialog}
      className="allowSheet"
      aria-label={title}
      onKeyDown={(e) => e.key === 'Escape' && (e.preventDefault(), cancel())}
      onCancel={(e) => (e.preventDefault(), cancel())}
    >
      <h2>{title}</h2>
      {step.at === 'start' && (
        <>
          <p>You get one token to paste into {app}. No addresses or secrets to type.</p>
          <label className="check">
            <input type="checkbox" checked={local} onChange={(e) => setLocal(e.target.checked)} /> The app runs on this
            computer, http://127.0.0.1 (Optional)
          </label>
        </>
      )}
      {step.at === 'invited' && (
        <>
          <p>Paste this into {app}’s sign-in settings. It works once, for ten minutes.</p>
          <CopyableValue value={step.token} what="token" masked="Invite token" />
          <p role="status">Waiting for {app}…</p>
        </>
      )}
      {step.at === 'claimed' && (
        <>
          <dl className="claim">
            <div>
              <dt>App</dt>
              <dd>{step.claim.app_name}</dd>
            </div>
            <div>
              <dt>Return address</dt>
              <dd>{step.claim.redirect_uri}</dd>
            </div>
            <div>
              <dt>Code</dt>
              <dd className="claimCode">{step.claim.code}</dd>
            </div>
          </dl>
          <p>Approve only if the address is your app’s and it shows the same code.</p>
        </>
      )}
      {step.at === 'approved' && <p role="status">Approved. The app finishes connecting by itself.</p>}
      {step.at === 'ended' && <p role="alert">This invite has ended.</p>}
      {error && <p role="alert">{error}</p>}
      <div className="sheetActions">
        <button type="button" disabled={busy} onClick={cancel}>
          {step.at === 'approved' || step.at === 'ended' ? 'Close' : 'Cancel'}
        </button>
        {step.at === 'start' && (
          <button className="primary" disabled={busy} onClick={invite}>
            Make token
          </button>
        )}
        {step.at === 'claimed' && (
          <button className="primary" disabled={busy} onClick={() => approve(step.id, step.claim.code)}>
            Approve and connect
          </button>
        )}
      </div>
    </dialog>
  )
}

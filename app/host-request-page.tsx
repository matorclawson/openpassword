'use client'
// The page a computer's printed link opens (`openpassword host connect`, Enter at the prompt). The owner compares the
// code and the key fingerprint with the terminal and approves with a passkey; the computer then connects to this
// workspace. The link's secret is after the # and never reaches a server log; it is sent in the request body only.
import { useEffect, useState } from 'react'

type Request = (path: string, body?: unknown, method?: string) => Promise<any>
type View = { id: string; label: string; code: string; key_fingerprint: string; group_access?: boolean; expires_at: string }

export function HostRequestPage({
  id,
  busy,
  request,
  work,
}: {
  id: string
  busy: boolean
  request: Request
  work: (f: () => Promise<void>) => Promise<void>
}) {
  const [link] = useState(() => (typeof location === 'undefined' ? '' : location.hash.slice(1)))
  const [view, setView] = useState<View>()
  const [problem, setProblem] = useState('')
  const [outcome, setOutcome] = useState<'approved' | 'denied'>()
  const [confirming, setConfirming] = useState(false)
  const path = 'admin/host-requests/' + encodeURIComponent(id)
  useEffect(() => {
    if (!link) {
      setProblem(
        'This link is not complete. Copy the whole link the computer printed, including the part after #.',
      )
      return
    }
    let live = true
    request(path + '/view', { link })
      .then((v: View) => live && setView(v))
      .catch((e) => live && setProblem((e as Error).message))
    return () => {
      live = false
    }
  }, [path, link, request])
  const heading = (
    <div className="heading">
      <div>
        <h1>Connect a computer</h1>
        <p>
          A computer asked to join this workspace. Agents on it can then ask for their own agent
          access.
        </p>
      </div>
    </div>
  )
  if (outcome === 'approved')
    return (
      <>
        {heading}
        <section className="panel bundle">
          <div role="status" className="bundleOutcome">
            <h2>{view?.label} is connected.</h2>
            <p>
              The terminal says “Computer connected”. It is listed under{' '}
              <a href="/workspace">Workspace → Computers</a>.
            </p>
          </div>
        </section>
      </>
    )
  if (outcome === 'denied')
    return (
      <>
        {heading}
        <section className="panel bundle">
          <div role="status" className="bundleOutcome">
            <h2>You refused this computer. Nothing was connected.</h2>
          </div>
        </section>
      </>
    )
  if (problem)
    return (
      <>
        {heading}
        <section className="panel bundle">
          <p role="alert">{problem}</p>
        </section>
      </>
    )
  if (!view) return <p role="status">Reading the request…</p>
  const until = new Date(view.expires_at).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  })
  return (
    <>
      {heading}
      <section className="panel bundle">
        <dl>
          <dt>Computer</dt>
          <dd>{view.label}</dd>
          <dt>Code</dt>
          <dd>
            <code>{view.code}</code>
          </dd>
          <dt>Key fingerprint</dt>
          <dd>
            <code>{view.key_fingerprint}</code>
          </dd>
          {view.group_access && (
            <>
              <dt>Group access</dt>
              <dd>
                <strong>Other accounts in a group on this computer can use its key.</strong> Approve only if every account
                in that group is yours or is trusted with what this computer can do.
              </dd>
            </>
          )}
        </dl>
        <p>
          <strong>
            Approve only a computer you are connecting yourself, now, at its terminal. If someone sent
            you this link, or you did not just run <code>openpassword host connect</code>, refuse it:
            an approved computer can ask for agent access in this workspace.
          </strong>
        </p>
        <p>
          Approve only if that terminal shows the same code and key fingerprint. Nothing happens if
          you leave it: the request ends at {until}.
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void work(async () => {
              await request(path + '/approve', { link, shown_code: view.code })
              setOutcome('approved')
            })
          }}
        >
          <button className="primary" disabled={busy}>
            Connect {view.label}
          </button>
          {confirming ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void work(async () => {
                    await request(path + '/deny', { link })
                    setOutcome('denied')
                  })
                }
              >
                Yes, refuse
              </button>
              <button type="button" className="quietLink" onClick={() => setConfirming(false)}>
                Keep it
              </button>
            </>
          ) : (
            <button
              type="button"
              className="quietLink"
              disabled={busy}
              onClick={() => setConfirming(true)}
            >
              Refuse
            </button>
          )}
        </form>
      </section>
    </>
  )
}

'use client'
import { useState, type FormEvent } from 'react'
import { Appearance } from '../../appearance'
import { request } from '../../console/api'
import { Brand } from '../../console/parts'
import { CopyableValue } from '../../copyable'

// Password recovery without email: this browser shows a challenge, and the host that runs OpenPassword answers it.
export default function Page() {
  const [help, setHelp] = useState<'service' | 'local' | 'user'>()
  const [challenge, setChallenge] = useState(''),
    [done, setDone] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  async function send(e: FormEvent<HTMLFormElement>, run: (data: Record<string, string>) => Promise<void>) {
    e.preventDefault()
    const data = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>
    setBusy(true)
    setError('')
    try {
      await run(data)
    } catch (x) {
      setError((x as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const command =
    help === 'service'
      ? 'sudo -n cat /var/lib/openpassword/operator.token | /opt/openpassword/current/node/bin/node /opt/openpassword/current/public/openpassword-cli.cjs auth reset ' +
        challenge +
        ' --operator-stdin'
      : 'openpassword auth reset ' + challenge
  return (
    <main className="login">
      <section className="loginArt">
        <Brand />
      </section>
      <div className="loginPane">
        <Appearance />
        <section className="loginForm">
          <h1>Reset your password</h1>
          {done ? (
            <p role="status">Password changed. Every session of this account has ended.</p>
          ) : !challenge ? (
            <form onSubmit={(e) =>
                send(e, async (data) => {
                  const begun = await request('auth/reset/begin', data)
                  setHelp(begun.help)
                  setChallenge(begun.challenge)
                })
              }>
              <label>
                Username
                <input name="username" autoComplete="username" maxLength={80} />
              </label>
              <small>Leave empty for the owner.</small>
              <button className="primary" disabled={busy}>
                Continue
              </button>
            </form>
          ) : (
            <form
              onSubmit={(e) =>
                send(e, async ({ code, password, username }) => {
                  await request('auth/reset/finish', { code: code.trim(), password, ...(username ? { username } : {}) })
                  setDone(true)
                })
              }
            >
              <p>On the computer that runs OpenPassword:</p>
              <CopyableValue value={command} what="command" />
              <label>
                Code it prints
                <input name="code" autoComplete="off" required />
              </label>
              <label>
                New password
                <input name="password" type="password" autoComplete="new-password" minLength={12} maxLength={256} required />
              </label>
              <label>
                New username
                <input name="username" autoComplete="username" maxLength={80} />
              </label>
              <small>Only if the command says the account has no username.</small>
              <button className="primary" disabled={busy}>
                Set password
              </button>
              <button type="button" className="quietLink" onClick={() => setChallenge('')}>
                Start again
              </button>
            </form>
          )}
          <a className="quietLink" href="/">
            Back to sign-in
          </a>
          {error && <p role="alert">{error}</p>}
        </section>
      </div>
    </main>
  )
}

'use client'
import { usePasskey } from './passkeys-client'
import { useEffect, useState, type FormEvent } from 'react'
type Request = (path: string, body?: unknown, method?: string) => Promise<any>
const labels: Record<string, string> = { google: 'Google', github: 'GitHub', apple: 'Apple' }
// One command for each way of installing; the broker says which applies.
const setupCommands = {
  service: {
    where: 'On the server, run this command with sudo.',
    text: 'sudo cat /var/lib/openpassword/operator.token | /opt/openpassword/current/node/bin/node /opt/openpassword/current/public/openpassword-cli.cjs setup-code --operator-stdin',
  },
  local: {
    where: 'In a second terminal on this computer, in the project folder, run this command.',
    text: 'node public/openpassword-cli.cjs setup-code',
  },
  user: {
    where: 'On the server, as the account that runs OpenPassword, run this command.',
    text: 'openpassword setup-code',
  },
}
export function ConsoleLogin({
  request,
  done,
}: {
  request: Request
  done: (setup: boolean) => Promise<void>
}) {
  const [status, setStatus] = useState<{
    setup: boolean
    origin: string
    providers: string[]
    google_owner?: boolean
    owner_hint?: string
    setup_help?: keyof typeof setupCommands
  }>()
  const [member, setMember] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const [byCode, setByCode] = useState(false)
  const [code, setCode] = useState(''),
    [account, setAccount] = useState(false),
    [copied, setCopied] = useState(false)
  useEffect(() => {
    setMember(new URLSearchParams(location.search).get('member') === '1')
    const failed = new URLSearchParams(location.search).get('signin') === 'failed'
    request('auth/status')
      .then((s) => {
        setStatus(s)
        // A new installation owned through Google has no linked account or password to fall back on yet.
        if (failed && s.setup && s.google_owner) {
          setError(
            'That did not work. Check that you chose ' + s.owner_hint + ' in Google, then try again.',
          )
        }
      })
      .catch((e) => setError(e.message))
    if (failed) setError('Sign-in was unsuccessful. Try the linked account or use your password.')
  }, [request])
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const data = Object.fromEntries(new FormData(e.currentTarget))
    setBusy(true)
    setError('')
    try {
      if (member) await request('admin/login', data)
      else
        await request(
          status?.setup ? 'auth/setup' : 'auth/password',
          status?.setup ? { ...data, token: code } : data,
        )
      await done(!!status?.setup && !member)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const setup = status?.setup && !member
  // The deployment names the owner's Google account, so a new installation needs no setup code and no form.
  // A setup code stays available behind a link: some addresses cannot create the owner that way.
  const googleSetup = setup && !!status?.google_owner && !byCode
  const command = status?.setup_help ?? 'user'
  async function continueWith(p: string) {
    try {
      setBusy(true)
      location.assign((await request('auth/' + p + '/start', { link: false })).url)
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <section className="loginForm">
      <h1>
        {setup
          ? account
            ? 'Create your sign-in'
            : byCode
              ? 'Set up with a one-time code'
              : 'Set up your team vault'
          : member
            ? 'Workspace member sign-in'
            : 'Sign in to OpenPassword'}
      </h1>
      {status && location.origin !== status.origin ? (
        <p role="alert">
          This page was opened at a different address from the one OpenPassword is set up for. Open{' '}
          <a href={status.origin}>{status.origin}</a>. If that address does not work, ask the person
          who installed this server.
        </p>
      ) : (
        status && (
          <>
            {googleSetup ? (
              <>
                <p>Sign in with the owner’s Google account: {status.owner_hint}</p>
                <button className="primary" disabled={busy} onClick={() => continueWith('google')}>
                  Continue with Google
                </button>
                <button
                  type="button"
                  className="quietLink"
                  onClick={() => {
                    setByCode(true)
                    setError('')
                  }}
                >
                  Other ways to set up
                </button>
              </>
            ) : setup && !account ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  setAccount(true)
                  setError('')
                }}
              >
                <p>
                  This step is for the person who installed this server. If that is not you, ask them
                  for a setup code.
                </p>
                <p>{setupCommands[command].where} Then paste the code it prints.</p>
                <code className="setupCommand">{setupCommands[command].text}</code>
                <button
                  type="button"
                  onClick={() =>
                    navigator.clipboard.writeText(setupCommands[command].text).then(
                      () => setCopied(true),
                      () => setError('Copying did not work. Select the command and copy it.'),
                    )
                  }
                >
                  {copied ? 'Copied' : 'Copy command'}
                </button>
                <label>
                  Setup code (Required)
                  <input
                    type="password"
                    autoComplete="off"
                    required
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                  />
                </label>
                <small>The code works for ten minutes.</small>
                <button className="primary">Continue</button>
                {byCode && (
                  <button
                    type="button"
                    className="quietLink"
                    onClick={() => {
                      setByCode(false)
                      setError('')
                    }}
                  >
                    Back to Google sign-in
                  </button>
                )}
              </form>
            ) : (
              <form onSubmit={submit} key={String(setup) + String(member)}>
                {!setup && !member && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true)
                      try {
                        const { id, options } = await request('auth/passkey/begin', {})
                        await request('auth/passkey/finish', {
                          id,
                          response: await usePasskey(options),
                        })
                        await done(false)
                      } catch {
                        setError('Passkey sign-in did not complete.')
                      } finally {
                        setBusy(false)
                      }
                    }}
                  >
                    Use a passkey
                  </button>
                )}
                {setup && (
                  <p>
                    This account manages people and shared logins in your workspace.{' '}
                    <button
                      type="button"
                      onClick={() => {
                        setAccount(false)
                        setError('')
                      }}
                    >
                      Use a different setup code
                    </button>
                  </p>
                )}
                {member && (
                  <label>
                    Workspace access token (Required)
                    <input required type="password" name="token" autoComplete="off" />
                  </label>
                )}
                {!member && (
                  <>
                    <label>
                      Username (Required)
                      <input name="username" autoComplete="username" maxLength={80} required />
                    </label>
                    <label>
                      {setup ? 'Choose a password (Required)' : 'Password (Required)'}
                      <input
                        type="password"
                        name="password"
                        minLength={setup ? 12 : 1}
                        maxLength={256}
                        autoComplete={setup ? 'new-password' : 'current-password'}
                        required
                      />
                    </label>
                    {setup && <small>At least 12 characters.</small>}
                  </>
                )}
                <button className="primary" disabled={busy}>
                  {setup ? 'Create account' : 'Sign in'}
                </button>
              </form>
            )}
            {setup && account && (
              <details>
                <summary>Use Google, GitHub or Apple instead</summary>
                <BootstrapSocial
                  code={code}
                  deployed={status.google_owner ? 'google' : undefined}
                  request={request}
                  origin={status.origin}
                  error={setError}
                />
              </details>
            )}
            {!setup &&
              !member &&
              status.providers.map((p) => (
                <button key={p} disabled={busy} onClick={() => continueWith(p)}>
                  Continue with {labels[p]}
                </button>
              ))}
            {!status.setup && (
              <button
                onClick={() => {
                  setMember(!member)
                  setError('')
                }}
              >
                {member ? 'Administrator sign-in' : 'Use a workspace access token'}
              </button>
            )}
          </>
        )
      )}
      {!status && !error && <p>Loading sign-in options…</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
type Provider = {
  provider: string
  client: string
  callback: string
  linked: boolean
  managed?: boolean
}
export function Authentication({ request }: { request: Request }) {
  const [apps, A] = useState<Provider[]>([]),
    [message, M] = useState(''),
    [busy, B] = useState(false)
  async function load() {
    A(await request('admin/authentication'))
  }
  useEffect(() => {
    load().catch((e) => M(e.message))
  }, [])
  async function act(f: () => Promise<void>) {
    B(true)
    M('')
    try {
      await f()
      await load()
    } catch (e) {
      M((e as Error).message)
    } finally {
      B(false)
    }
  }
  return (
    <section className="authentication">
      <h2>Authentication</h2>
      <p>Configure the OAuth apps available to profiles on this installation.</p>
      {apps.map((p) => (
        <details key={p.provider}>
          <summary>
            {labels[p.provider]} · {p.linked ? 'Linked' : p.client ? 'Ready to link' : 'Optional'}
          </summary>
          {p.managed ? (
            <p>This deployment provides the {labels[p.provider]} client. It is set on the host.</p>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                const form = e.currentTarget,
                  data = Object.fromEntries(new FormData(form))
                void act(async () => {
                  await request('admin/authentication/' + p.provider, data)
                  form.reset()
                  window.dispatchEvent(new Event('signin-apps-updated'))
                  M('Saved. You can link this provider under My profile.')
                })
              }}
            >
              <p>
                <a
                  href={
                    p.provider === 'google'
                      ? 'https://console.cloud.google.com/auth/clients'
                      : p.provider === 'apple'
                        ? 'https://developer.apple.com/account/resources/identifiers/list'
                        : 'https://github.com/settings/developers'
                  }
                  target="_blank"
                  rel="noreferrer"
                >
                  Open {labels[p.provider]} developer settings
                </a>
              </p>
              <label>
                Callback URL
                <input value={p.callback} readOnly onFocus={(e) => e.target.select()} />
              </label>
              <label>
                {p.provider === 'apple' ? 'Services ID' : 'Client ID'}
                <input name="client" defaultValue={p.client} required />
              </label>
              <label>
                {p.provider === 'apple' ? 'Apple signed client secret (JWT)' : 'Client secret'}
                <input type="password" name="secret" autoComplete="new-password" required />
              </label>
              <button disabled={busy}>Save credentials</button>
            </form>
          )}
          {p.managed && p.linked && (
            <p>To link another account, first unlink this one under My profile.</p>
          )}
          {p.client && !(p.managed && p.linked) && (
            <>
              <button
                disabled={busy}
                onClick={() =>
                  act(async () => {
                    location.assign(
                      (await request('auth/' + p.provider + '/start', { link: true })).url,
                    )
                  })
                }
              >
                Link my {labels[p.provider]} account
              </button>
              {!p.managed && (
                <button
                  disabled={busy}
                  onClick={() =>
                    act(async () => {
                      await request('admin/authentication/' + p.provider, undefined, 'DELETE')
                      window.dispatchEvent(new Event('signin-apps-updated'))
                    })
                  }
                >
                  Remove {labels[p.provider]} sign-in
                </button>
              )}
            </>
          )}
        </details>
      ))}
      {message && <p role="status">{message}</p>}
    </section>
  )
}

function BootstrapSocial({
  code,
  deployed,
  request,
  origin,
  error,
}: {
  // A provider the deployment supplies takes no client typed in here.
  deployed?: string
  request: Request
  origin: string
  code: string
  error: (m: string) => void
}) {
  const offered = Object.entries(labels).filter(([id]) => id !== deployed)
  const [provider, P] = useState(offered[0][0])
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault()
        const setup = Object.fromEntries(new FormData(e.currentTarget))
        try {
          location.assign(
            (
              await request('auth/' + provider + '/start', {
                link: false,
                setup: { ...setup, token: code },
              })
            ).url,
          )
        } catch (ex) {
          error((ex as Error).message)
        }
      }}
    >
      <label>
        Sign-in provider (Required)
        <select value={provider} onChange={(e) => P(e.target.value)}>
          {offered.map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <p>In the provider’s developer settings, set this as the callback address.</p>
      <input
        aria-label="Callback address to copy"
        value={origin + '/api/auth/' + provider + '/callback'}
        readOnly
      />
      <label>
        {provider === 'apple' ? 'Services ID (Required)' : 'Client ID (Required)'}
        <input name="client" required />
      </label>
      <label>
        {provider === 'apple' ? 'Signed client secret, JWT (Required)' : 'Client secret (Required)'}
        <input name="secret" type="password" required />
      </label>
      <button>Continue with {labels[provider]}</button>
    </form>
  )
}
export function Profile({ request }: { request: Request }) {
  const [profile, P] = useState<{
      role: string
      username?: string
      providers: { provider: string; linked: number }[]
    }>(),
    [message, M] = useState('')
  const [keys, setKeys] = useState<{ id: string; label: string }[]>([])
  async function load() {
    P(await request('profile'))
    setKeys(await request('profile/passkeys'))
  }
  useEffect(() => {
    const refresh = () => load().catch((e) => M(e.message))
    refresh()
    window.addEventListener('signin-apps-updated', refresh)
    return () => window.removeEventListener('signin-apps-updated', refresh)
  }, [])
  async function act(fn: () => Promise<void>) {
    try {
      await fn()
      await load()
      M('Profile updated.')
    } catch (e) {
      M((e as Error).message)
    }
  }
  return (
    <section className="authentication">
      <h2>My profile</h2>
      <p>Workspace role · {profile?.role}</p>
      <details>
        <summary>Sign-in passkeys</summary>
        {keys.map((k) => (
          <p key={k.id}>
            {k.label}{' '}
            <button
              onClick={() =>
                act(() =>
                  request('profile/passkeys/' + encodeURIComponent(k.id), undefined, 'DELETE'),
                )
              }
            >
              Remove passkey
            </button>
          </p>
        ))}
        <form
          onSubmit={(e) => {
            e.preventDefault()
            const f = new FormData(e.currentTarget)
            e.currentTarget.reset()
            void act(async () => {
              const { id, options } = await request('profile/passkeys/begin', {
                password: f.get('password'),
              })
              await request('profile/passkeys/finish', {
                id,
                label: f.get('label'),
                response: await usePasskey(options, true),
              })
            })
          }}
        >
          <label>
            Passkey name
            <input name="label" required maxLength={80} />
          </label>
          <label>
            Current sign-in password
            <input type="password" name="password" required autoComplete="current-password" />
          </label>
          <button>Add passkey</button>
        </form>
      </details>
      <details>
        <summary>
          {profile?.username ? 'Change username or password' : 'Add username and password'}
        </summary>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            const form = e.currentTarget,
              data = Object.fromEntries(new FormData(form))
            void act(async () => {
              await request('profile/password', data)
              form.reset()
            })
          }}
        >
          <label>
            Username
            <input name="username" defaultValue={profile?.username} required />
          </label>
          {profile?.username && (
            <label>
              Current password
              <input
                name="current_password"
                type="password"
                required
                autoComplete="current-password"
              />
            </label>
          )}
          <label>
            New password
            <input
              name="password"
              type="password"
              minLength={12}
              autoComplete="new-password"
              required
            />
          </label>
          <button>Save password</button>
        </form>
        {profile?.username && (
          <button onClick={() => act(() => request('profile/password', undefined, 'DELETE'))}>
            Remove password
          </button>
        )}
      </details>
      {profile?.providers.map(({ provider, linked }) => (
        <button
          key={provider}
          onClick={() =>
            act(async () => {
              if (linked) await request('profile/' + provider, undefined, 'DELETE')
              else
                location.assign((await request('auth/' + provider + '/start', { link: true })).url)
            })
          }
        >
          {linked ? 'Unlink' : 'Link'} {labels[provider]}
        </button>
      ))}
      {message && <p role="status">{message}</p>}
    </section>
  )
}

'use client'
import { passkeyFailure, usePasskey } from './passkeys-client'
import { CopyableValue } from './copyable'
import {
  beginPasskey,
  confirmedProvider,
  confirmSignIn,
  finishPasskey,
  laterKey,
  passkeyProblem,
  type Attempt,
} from './fingerprint'
import { useEffect, useRef, useState, type FormEvent } from 'react'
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
    passkey?: boolean
    password?: boolean
    setup_help?: keyof typeof setupCommands
  }>()
  const [member, setMember] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const [byCode, setByCode] = useState(false)
  const [code, setCode] = useState(''),
    [account, setAccount] = useState(false),
    [byPassword, setByPassword] = useState(false)
  useEffect(() => {
    setMember(new URLSearchParams(location.search).get('member') === '1')
    const failed = new URLSearchParams(location.search).get('signin') === 'failed'
    request('auth/status')
      .then((s) => {
        setStatus(s)
        // A new installation owned through Google has no linked account or password to fall back on yet.
        if (failed && s.setup && s.google_owner) {
          setError(
            'That did not work. Check that you chose ' +
              s.owner_hint +
              ' in Google, then try again.',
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
      sessionStorage.removeItem(laterKey)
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
  // One way first: a passkey where one is set up, then a connected account. The password form is behind a link
  // whenever either exists.
  const otherWays = !!status && !status.setup && (status.passkey || status.providers.length > 0)
  const showForm = !!status && (status.setup || member || byPassword || !otherWays)
  async function withFingerprint() {
    setBusy(true)
    setError('')
    try {
      const { id, options } = await request('auth/passkey/begin', {})
      await request('auth/passkey/finish', { id, response: await usePasskey(options) })
      sessionStorage.removeItem(laterKey)
      await done(false)
    } catch (e) {
      setError(passkeyFailure(e)?.message ?? 'Passkey sign-in did not complete.')
    } finally {
      setBusy(false)
    }
  }
  async function continueWith(p: string) {
    try {
      setBusy(true)
      sessionStorage.setItem('openpassword.destination', location.pathname)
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
                  This step is for the person who installed this server. If that is not you, ask
                  them for a setup code.
                </p>
                <p>{setupCommands[command].where} Then paste the code it prints.</p>
                <CopyableValue value={setupCommands[command].text} what="command" />
                <label>
                  Setup code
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
            ) : showForm ? (
              <form onSubmit={submit} key={String(setup) + String(member)}>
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
                    Workspace access token
                    <input required type="password" name="token" autoComplete="off" />
                  </label>
                )}
                {!member && (
                  <>
                    <label>
                      Username
                      <input name="username" autoComplete="username" maxLength={80} required />
                    </label>
                    <label>
                      {setup ? 'Choose a password' : 'Password'}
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
            ) : null}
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
            {!status.setup && !member && status.passkey && (
              <button className="primary" disabled={busy} onClick={withFingerprint}>
                Sign in with passkey
              </button>
            )}
            {!status.setup &&
              !member &&
              status.providers.map((p) => (
                <button key={p} disabled={busy} onClick={() => continueWith(p)}>
                  Continue with {labels[p]}
                </button>
              ))}
            {otherWays && !member && !byPassword && status.password && (
              <button type="button" className="quietLink" onClick={() => setByPassword(true)}>
                Use a password instead
              </button>
            )}
            {!status.setup && (
              <div className="signinMore">
                <button
                  type="button"
                  className="quietLink"
                  onClick={() => {
                    setMember(!member)
                    setError('')
                  }}
                >
                  {member ? 'Administrator sign-in' : 'Use a workspace access token'}
                </button>
                <a className="quietLink" href="/login/reset">
                  Forgot your password?
                </a>
              </div>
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
      <h2>Sign-in options</h2>
      <p>Optional. You only need this to add another way for people to sign in.</p>
      {apps.map((p) => (
        <details key={p.provider}>
          <summary>
            {labels[p.provider]} ·{' '}
            {p.managed
              ? 'Set up by this server'
              : p.linked
                ? 'Connected to your account'
                : p.client
                  ? 'Set up'
                  : 'Not set up'}
          </summary>
          {p.managed ? (
            <p>This server provides {labels[p.provider]} sign-in. There is nothing to fill in.</p>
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
                  M('Saved. You can now connect your account under Security.')
                })
              }}
            >
              <p>
                1.{' '}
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
                  Open {labels[p.provider]}’s developer settings
                </a>{' '}
                and create a web sign-in app.
              </p>
              <p>2. Copy this into its callback address box</p>
              <CopyableValue value={p.callback} what="address" />
              <p>3. Paste what {labels[p.provider]} gives you.</p>
              <label>
                {p.provider === 'apple' ? 'Services ID' : 'Client ID'}
                <input name="client" defaultValue={p.client} required />
              </label>
              <label>
                {p.provider === 'apple'
                  ? 'Signed client secret, JWT'
                  : 'Client secret'}
                <input type="password" name="secret" autoComplete="new-password" required />
              </label>
              <button disabled={busy}>Save</button>
            </form>
          )}
          {p.managed && p.linked && (
            <p>Your account is connected. To connect a different one, disconnect it first.</p>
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
                Connect my {labels[p.provider]} account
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
        Sign-in provider
        <select required value={provider} onChange={(e) => P(e.target.value)}>
          {offered.map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <p>In the provider’s developer settings, set this as the callback address.</p>
      <CopyableValue value={origin + '/api/auth/' + provider + '/callback'} what="address" />
      <label>
        {provider === 'apple' ? 'Services ID' : 'Client ID'}
        <input name="client" required />
      </label>
      <label>
        {provider === 'apple' ? 'Signed client secret, JWT' : 'Client secret'}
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
  const [keys, setKeys] = useState<{ id: string; label: string; added?: number }[]>([]),
    [adding, setAdding] = useState(false),
    [approved, setApproved] = useState<Attempt>(),
    [renaming, setRenaming] = useState(''),
    [editing, setEditing] = useState<'username' | 'password'>(),
    [busy, setBusy] = useState(false)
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
  async function act(fn: () => Promise<void>, said = 'Saved.') {
    setBusy(true)
    M('')
    try {
      await fn()
      await load()
      M(said)
    } catch (e) {
      M(passkeyProblem(e))
    } finally {
      setBusy(false)
    }
  }
  async function create(attempt: Attempt) {
    await finishPasskey(request, attempt)
    setApproved(undefined)
    setAdding(false)
    window.dispatchEvent(new Event('passkeys-updated'))
  }
  // The first passkey rests on a recent sign-in, so one click is enough. A later one is approved with a passkey
  // already held, and then made on this device with a second click.
  async function setUpFirst() {
    const { recent } = await request('profile/passkeys/ready')
    if (recent) return create(await beginPasskey(request))
    const provider = await confirmedProvider(request)
    if (!provider) throw Error('Lock the workspace and sign in again, then set it up.')
    await confirmSignIn(request, provider)
  }
  const linked = profile?.providers.filter((p) => p.linked).length ?? 0
  // The broker refuses to remove the last of these; say so before anyone tries.
  const only = (profile?.username ? 1 : 0) + linked <= 1
  const names = keys.map((k) => k.label).join(' or ')
  return (
    <section className="authentication">
      <h2>How you sign in</h2>
      <p>Your role: {profile?.role}</p>
      {keys.map((k) => (
        <div className="signinRow" key={k.id}>
          <strong>Passkey on {k.label}</strong>
          <span>{k.added ? 'Added ' + new Date(k.added).toLocaleDateString() : ''}</span>
          <button
            aria-label={'Rename ' + k.label}
            onClick={() => setRenaming(renaming === k.id ? '' : k.id)}
          >
            Rename
          </button>
          <button
            aria-label={'Remove passkey on ' + k.label}
            disabled={busy}
            onClick={() =>
              act(
                () => request('profile/passkeys/' + encodeURIComponent(k.id), undefined, 'DELETE'),
                'Removed.',
              )
            }
          >
            Remove
          </button>
          {renaming === k.id && (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                const label = new FormData(e.currentTarget).get('label')
                void act(async () => {
                  await request('profile/passkeys/name', { id: k.id, label })
                  setRenaming('')
                })
              }}
            >
              <label>
                New name
                <input name="label" defaultValue={k.label} required maxLength={80} />
              </label>
              <button disabled={busy}>Save name</button>
            </form>
          )}
        </div>
      ))}
      {!keys.length ? (
        <div className="signinRow">
          <strong>Passkeys</strong>
          <span>None</span>
          <button className="primary" disabled={busy} onClick={() => act(setUpFirst, 'Done.')}>
            Set up a passkey
          </button>
        </div>
      ) : !adding ? (
        <div className="signinRow">
          <button onClick={() => setAdding(true)}>Add a passkey on another device</button>
        </div>
      ) : (
        <div>
          <p>
            To add a phone or another computer, open{' '}
            {typeof location === 'undefined' ? '' : location.origin} on it, sign in, and choose this
            button there. When your browser asks for approval it can show a QR code, so that a
            device you already set up can approve.
          </p>
          {approved ? (
            <button
              className="primary"
              disabled={busy}
              onClick={() => act(() => create(approved), 'Done.')}
            >
              Set up this device
            </button>
          ) : (
            <button
              className="primary"
              disabled={busy}
              onClick={() => act(async () => setApproved(await beginPasskey(request)), 'Approved.')}
            >
              Approve with your passkey on {names}
            </button>
          )}
          <button
            onClick={() => {
              setAdding(false)
              setApproved(undefined)
            }}
          >
            Cancel
          </button>
        </div>
      )}
      <div className="signinRow">
        <strong>Username</strong>
        <span>{profile?.username ?? 'None'}</span>
        {profile?.username && <button onClick={() => setEditing('username')}>Edit</button>}
      </div>
      <div className="signinRow">
        <strong>Password</strong>
        <span>{profile?.username ? 'Set' : 'Not set'}</span>
        <button onClick={() => setEditing('password')}>{profile?.username ? 'Change password' : 'Add password'}</button>
      </div>
      {profile?.providers.map(({ provider, linked }) => (
        <div className="signinRow" key={provider}>
          <strong>{labels[provider]}</strong>
          <span>{linked ? 'Connected' : 'Not connected'}</span>
          <button
            aria-label={(linked ? 'Disconnect ' : 'Connect ') + labels[provider]}
            disabled={busy || (!!linked && only)}
            title={linked && only ? 'This is the only way you can sign in.' : undefined}
            onClick={() =>
              act(async () => {
                if (linked) await request('profile/' + provider, undefined, 'DELETE')
                else location.assign((await request('auth/' + provider + '/start', { link: true })).url)
              })
            }
          >
            {linked ? 'Disconnect' : 'Connect'}
          </button>
        </div>
      ))}
      {editing && (
        <SignInChange
          what={editing}
          username={profile?.username}
          close={() => setEditing(undefined)}
          save={async (data) => {
            await request('profile/' + editing, data)
            await load()
            M(editing === 'username' ? 'Username changed.' : 'Password saved.')
          }}
        />
      )}
      {message && <p role="status">{message}</p>}
    </section>
  )
}

// One change to how you sign in, in its own small dialog. A rename asks for the new name alone.
function SignInChange({
  what,
  username,
  save,
  close,
}: {
  what: 'username' | 'password'
  username?: string
  save: (data: Record<string, FormDataEntryValue>) => Promise<void>
  close: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  useEffect(() => dialog.current?.showModal(), [])
  const title = what === 'username' ? 'Change username' : username ? 'Change password' : 'Add password'
  return (
    <dialog ref={dialog} className="allowSheet" aria-label={title} onCancel={(e) => (e.preventDefault(), close())}>
      <h2>{title}</h2>
      <form
        className="signinChange"
        onSubmit={async (e) => {
          e.preventDefault()
          setBusy(true)
          setError('')
          try {
            await save(Object.fromEntries(new FormData(e.currentTarget)))
            close()
          } catch (x) {
            setError(passkeyProblem(x))
            setBusy(false)
          }
        }}
      >
        {what === 'username' && (
          <label>
            New username
            <input name="username" defaultValue={username} required maxLength={80} autoComplete="username" autoFocus />
          </label>
        )}
        {what === 'password' && (
          <>
            {username ? (
              <>
                {/* For password managers: which account this password is for. */}
                <input type="hidden" name="username" value={username} autoComplete="username" />
                <label>
                  Current password
                  <input name="current_password" type="password" required autoComplete="current-password" autoFocus />
                </label>
              </>
            ) : (
              <label>
                Username
                <input name="username" required maxLength={80} autoComplete="username" autoFocus />
              </label>
            )}
            <label>
              New password, at least 12 characters
              <input name="password" type="password" minLength={12} required autoComplete="new-password" />
            </label>
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <div className="sheetActions">
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button className="primary" disabled={busy}>
            Save
          </button>
        </div>
      </form>
    </dialog>
  )
}

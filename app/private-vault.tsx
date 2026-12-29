'use client'
import { CopyableValue } from './copyable'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { newVaultKey, privateScheme } from './private-crypto'
import { PrivateUnlock } from './private-items'
import { usePrivateSession } from './private-session'
import { upgradePrivateVault } from './upgrade-private-vault'
import { VaultAccess } from './vault-access'
import { ReadSharing } from './read-sharing'
type Api = (path: string, body?: unknown, method?: string) => Promise<any>
type Props = { request: Api }
// Settings → Security: setting up the private vault, recovering it and reading what others shared.
export function PrivateVault(props: Props) {
  const [epoch, setEpoch] = useState(0)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const lock = () => setEpoch((n) => n + 1)
    const reset = () => {
      clearTimeout(timer)
      timer = setTimeout(lock, 300000)
    }
    const hidden = () => {
      if (document.hidden) lock()
    }
    reset()
    window.addEventListener('pointerdown', reset)
    window.addEventListener('keydown', reset)
    document.addEventListener('visibilitychange', hidden)
    window.addEventListener('pagehide', lock)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('pointerdown', reset)
      window.removeEventListener('keydown', reset)
      document.removeEventListener('visibilitychange', hidden)
      window.removeEventListener('pagehide', lock)
    }
  }, [])
  return <PrivateSession key={epoch} {...props} lock={() => setEpoch((n) => n + 1)} />
}
function PrivateSession({ request, lock }: Props & { lock: () => void }) {
  const life = useRef<AbortController | null>(null)
  useEffect(() => {
    const c = new AbortController()
    life.current = c
    return () => c.abort()
  }, [])
  const [upgradeKey, setUpgradeKey] = useState('')
  const [count, setCount] = useState(0)
  const vault = usePrivateSession(request),
    { page, key } = vault
  const [recovery, R] = useState(''),
    [error, E] = useState(''),
    [busy, B] = useState(false)
  useEffect(() => {
    if (vault.failed) E('Could not load your private vault.')
  }, [vault.failed])
  async function act(fn: () => Promise<void>) {
    B(true)
    E('')
    try {
      await fn()
    } catch (e) {
      E(
        e instanceof DOMException
          ? 'Could not unlock or authenticate this vault item.'
          : (e as Error).message,
      )
    } finally {
      B(false)
    }
  }
  function form(fn: (f: FormData) => Promise<void>) {
    return (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault()
      const f = new FormData(e.currentTarget)
      void act(() => fn(f))
    }
  }
  return (
    <section className="authentication privateHome">
      <h2>Private vault</h2>
      {key && page.scheme === privateScheme && (
        <VaultAccess vault={key} api={request} page={page} locked={false} open={vault.open} />
      )}
      {page?.check && !key && <PrivateUnlock vault={vault} request={request} />}
      {!key ? (
        page &&
        !page.check && (
          <>
            <p>
              Your browser encrypts item names and secrets. Save your private vault key separately so you can unlock
              them on another device.
            </p>
            {!recovery && <button onClick={() => R(newVaultKey())}>Create my private vault</button>}
            {recovery && (
              <form
                onSubmit={form(async (f) => {
                  await vault.unlock(String(f.get('key')).trim(), String(f.get('passphrase')), recovery)
                  R('')
                })}
              >
                <p>Save this private vault key</p>
                <CopyableValue value={recovery} what="key" />
                <p>OpenPassword cannot recover this key. Losing the last copy means losing access to your private items.</p>
                <label>
                  Confirm your saved key
                  <input type="password" name="key" required autoComplete="off" />
                </label>
                <label>
                  Vault passphrase
                  <input name="passphrase" type="password" autoComplete="new-password" minLength={12} required />
                </label>
                <p>Keep your vault passphrase and saved key separately. You need both to unlock this vault.</p>
                <button disabled={busy}>Unlock private vault</button>
              </form>
            )}
          </>
        )
      ) : (
        <>
          <button onClick={lock}>Lock private vault</button>{' '}
          {page.scheme === privateScheme && (
            <ReadSharing
              api={request}
              vault={key}
              tenant={page.tenant}
              profile={page.profile}
              secret={async () => {
                throw Error()
              }}
            />
          )}
          {page.scheme === 'raw-v1' && !upgradeKey && (
            <button
              onClick={() => {
                setUpgradeKey(newVaultKey())
                setCount(0)
              }}
            >
              Upgrade vault protection
            </button>
          )}
          {upgradeKey && (
            <form
              onSubmit={form(async (f) => {
                if (
                  String(f.get('saved')).trim() !== upgradeKey ||
                  f.get('password') !== f.get('confirm')
                )
                  throw Error('The saved key or passphrase confirmation did not match')
                await upgradePrivateVault(
                  request,
                  page,
                  key,
                  upgradeKey,
                  String(f.get('password')),
                  life.current!.signal,
                  setCount,
                )
                lock()
              })}
            >
              <h2>Upgrade vault protection</h2>
              <p>
                Save the new key and a separate passphrase. Keep the old key for earlier backups.
                Upgrading expires pending CLI deposits. Keep this page open until the vault locks,
                then unlock with both new factors.
              </p>
              <p>New private vault key</p>
              <CopyableValue value={upgradeKey} what="key" />
              <label>
                Confirm saved new key
                <input disabled={busy} required name="saved" type="password" autoComplete="off" />
              </label>
              <label>
                New vault passphrase
                <input
                  required
                  minLength={12}
                  disabled={busy}
                  name="password"
                  type="password"
                  autoComplete="new-password"
                />
              </label>
              <label>
                Confirm new passphrase
                <input
                  disabled={busy}
                  required
                  name="confirm"
                  type="password"
                  autoComplete="new-password"
                />
              </label>
              <button disabled={busy}>Upgrade and lock vault</button>
              <button type="button" disabled={busy} onClick={() => setUpgradeKey('')}>
                Cancel
              </button>
              {busy && <p role="status">{count} items prepared</p>}
            </form>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}

'use client'
import { CopyableValue } from './copyable'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { newVaultKey, privateScheme } from './private-crypto'
import { usePrivateSession, type PrivateItem as Item } from './private-session'
import { upgradePrivateVault } from './upgrade-private-vault'
import { VaultAccess } from './vault-access'
import { ReadSharing } from './read-sharing'
import { sealInput } from './intake'
type Api = (path: string, body?: unknown, method?: string) => Promise<any>
type Props = { request: Api; providers: Record<string, { name: string }> }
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
function PrivateSession({ request, providers, lock }: Props & { lock: () => void }) {
  const life = useRef<AbortController | null>(null)
  useEffect(() => {
    const c = new AbortController()
    life.current = c
    return () => c.abort()
  }, [])
  const [upgradeKey, setUpgradeKey] = useState('')
  const [count, setCount] = useState(0)
  const [ticket, setTicket] = useState('')
  const [revealed, showSecret] = useState('')
  const vault = usePrivateSession(request),
    { page, key, items } = vault
  const [recovery, R] = useState(''),
    [selected, S] = useState<Item>(),
    [mode, M] = useState(''),
    [error, E] = useState(''),
    [busy, B] = useState(false),
    [notice, N] = useState('')
  useEffect(() => {
    if (vault.failed) E('Could not load your private vault.')
  }, [vault.failed])
  // Whatever was open or revealed belongs to the listing just replaced.
  const reset = () => {
    showSecret('')
    R('')
    S(undefined)
    M('')
  }
  const turn = async (after?: string) => {
    await vault.turn(after)
    reset()
  }
  async function act(fn: () => Promise<void>) {
    B(true)
    E('')
    N('')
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
      <h1>Private vault</h1>
      {page?.scheme === privateScheme && page.check && (
        <VaultAccess
          vault={key}
          api={request}
          key={key ? 'open' : 'locked'}
          page={page}
          locked={!key}
          open={async (k) => {
            await vault.open(k)
            reset()
          }}
        />
      )}
      {!key ? (
        <>
          <p>
            Your browser encrypts item names and secrets. Save your private vault key separately so
            you can unlock them on another device.
          </p>
          {page && !page.check && !recovery && (
            <button onClick={() => R(newVaultKey())}>Create my private vault</button>
          )}
          {recovery && (
            <>
              <p>Save this private vault key</p>
              <CopyableValue value={recovery} what="key" />
              <p>
                OpenPassword cannot recover this key. Losing the last copy means losing access to
                your private items.
              </p>
            </>
          )}
          {page && (page.check || recovery) && (
            <form
              onSubmit={form(async (f) => {
                await vault.unlock(String(f.get('key')).trim(), String(f.get('passphrase')), recovery)
                reset()
              })}
            >
              <label>
                {recovery ? 'Confirm your saved key' : 'Private vault key'}
                <input type="password" name="key" required autoComplete="off" />
              </label>
              {(!page.check || page.scheme === privateScheme) && (
                <label>
                  Vault passphrase
                  <input
                    name="passphrase"
                    type="password"
                    autoComplete={page.check ? 'current-password' : 'new-password'}
                    minLength={12}
                    required
                  />
                </label>
              )}
              {(!page.check || page.scheme === privateScheme) && (
                <p>
                  Keep your vault passphrase and saved key separately. You need both to unlock this
                  vault.
                </p>
              )}
              <button disabled={busy}>Unlock private vault</button>
            </form>
          )}
        </>
      ) : (
        <>
          <button onClick={lock}>Lock private vault</button>{' '}
          {page.scheme === privateScheme && (
            <ReadSharing
              key={selected?.id || 'directory'}
              api={request}
              vault={key}
              tenant={page.tenant}
              profile={page.profile}
              item={selected}
              secret={async () => {
                if (!selected) throw Error()
                return vault.value(selected)
              }}
            />
          )}
          {page.scheme === 'raw-v1' && !upgradeKey && (
            <button
              onClick={() => {
                setUpgradeKey(newVaultKey())
                setCount(0)
                M('')
                S(undefined)
                showSecret('')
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
          {!upgradeKey && (
            <>
              <button
                onClick={() => {
                  showSecret('')
                  S(undefined)
                  M('edit')
                }}
              >
                Add private item
              </button>
              {items.map((i) => (
                <article key={i.id}>
                  <button
                    onClick={() => {
                      showSecret('')
                      S(i)
                      M('detail')
                      N('')
                    }}
                  >
                    {i.title}
                  </button>
                  <small>
                    {i.connections.length
                      ? i.connections.length + ' gateway connections'
                      : 'Only in your private vault'}
                  </small>
                </article>
              ))}
              {page.next && (
                <button
                  disabled={busy}
                  onClick={() =>
                    act(() => turn(page.next))
                  }
                >
                  Next page
                </button>
              )}
              {items.length > 0 && (
                <button
                  disabled={busy}
                  onClick={() => act(() => turn())}
                >
                  First page
                </button>
              )}
              {selected && mode === 'detail' && (
                <section>
                  <h2>{selected.title}</h2>
                  <p>••••••••</p>
                  <button
                    disabled={busy}
                    onClick={() =>
                      act(async () => {
                        showSecret(await vault.value(selected))
                        M('reveal')
                      })
                    }
                  >
                    Reveal secret
                  </button>
                  <button
                    disabled={busy}
                    onClick={() =>
                      act(async () => {
                        showSecret(await vault.value(selected))
                        M('edit')
                      })
                    }
                  >
                    Edit item
                  </button>
                  <button onClick={() => M('delegate')}>Delegate to gateway</button>
                  {selected.connections.map((c) => (
                    <a key={c.id} href={'/vault/' + c.id}>
                      {c.label}
                    </a>
                  ))}
                  {!selected.connections.length && (
                    <button onClick={() => M('delete')}>Delete item…</button>
                  )}
                </section>
              )}
              {selected && mode === 'delete' && (
                <>
                  <p>Delete {selected.title} from your private vault?</p>
                  <button
                    disabled={busy}
                    onClick={() =>
                      act(async () => {
                        await request(
                          'profile/vault/items/' +
                            selected.id +
                            (page.generation ? '?generation=' + page.generation : ''),
                          undefined,
                          'DELETE',
                        )
                        await turn()
                      })
                    }
                  >
                    Confirm deletion
                  </button>
                  <button onClick={() => M('detail')}>Cancel</button>
                </>
              )}
              {selected && mode === 'reveal' && (
                <>
                  <code>{revealed}</code>
                  <button
                    onClick={() => {
                      showSecret('')
                      M('detail')
                    }}
                  >
                    Hide secret
                  </button>
                </>
              )}
              {ticket && (
                <section>
                  <p>
                    Give this receipt to the CLI operator. It can finish saving only this encrypted
                    item for five minutes. Keep this web session signed in.
                  </p>
                  <CopyableValue value={ticket} what="receipt" />
                  <button onClick={() => setTicket('')}>Hide receipt</button>
                </section>
              )}
              {mode === 'edit' && (
                <form
                  key={selected?.id || 'new'}
                  onSubmit={form(async (f) => {
                    const id = selected?.id || crypto.randomUUID()
                    const value = await vault.seal(id, String(f.get('title')), String(f.get('secret')))
                    if (!selected && f.get('delivery') === 'cli') {
                      const prepared = await request('profile/vault/deposits', {
                        id,
                        value,
                        generation: page.generation,
                      })
                      setTicket(prepared.ticket)
                      M('')
                      return
                    }
                    await request('profile/vault/items', {
                      id,
                      value,
                      revision: selected?.revision || 0,
                      generation: page.generation,
                    })
                    await turn()
                    N('Private item saved')
                  })}
                >
                  <label>
                    Item name
                    <input name="title" defaultValue={selected?.title} maxLength={200} required />
                  </label>
                  <label>
                    Secret
                    <input
                      name="secret"
                      type="password"
                      defaultValue={revealed}
                      maxLength={8000}
                      autoComplete="new-password"
                      required
                    />
                  </label>
                  {!selected && (
                    <label>
                      <input type="checkbox" name="delivery" value="cli" />
                      Prepare a one-time CLI deposit
                    </label>
                  )}
                  <button disabled={busy}>Save private item</button>
                </form>
              )}
              {mode === 'delegate' && selected && (
                <form
                  onSubmit={form(async (f) => {
                    const sealed = await sealInput(
                      await vault.value(selected),
                      await request('admin/intake', {}),
                    )
                    await request('admin/connections', {
                      private_source: selected.id,
                      ownership: 'personal',
                      provider: f.get('provider'),
                      label: f.get('label'),
                      external_identity: f.get('account'),
                      sealed,
                    })
                    await turn()
                    N('Gateway copy created. Give each agent its own agent access.')
                  })}
                >
                  <h2>Delegate {selected.title}</h2>
                  <p>
                    The gateway will hold a decryptable copy for unattended use. Later edits to this
                    private item do not rotate that copy. Revoke it under Connections.
                  </p>
                  <label>
                    Provider
                    <select aria-label="Provider" name="provider">
                      {Object.entries(providers).map(([id, p]) => (
                        <option key={id} value={id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Gateway connection name
                    <input name="label" required />
                  </label>
                  <label>
                    Provider account identity
                    <input name="account" required />
                  </label>
                  <p>
                    The running gateway can decrypt this delegated copy to call the provider.
                    Revoking an agent stops its future calls. Rotate the provider credential if the
                    gateway was compromised.
                  </p>
                  <button disabled={busy}>Authorize gateway copy</button>
                  <button type="button" onClick={() => M('detail')}>
                    Cancel
                  </button>
                </form>
              )}
            </>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </section>
  )
}

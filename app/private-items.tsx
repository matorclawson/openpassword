'use client'
// Private items as the vault screen shows them: the same rows and pane as any item, opened by a key that stays here.
import { useEffect, useState, type FormEvent } from 'react'
import { ArrowLeft, ChevronRight, Copy, Eye, EyeOff, KeyRound, MoreHorizontal } from 'lucide-react'
import { CopyableValue } from './copyable'
import { sealInput } from './intake'
import { ItemMark } from './item-mark'
import { privateScheme } from './private-crypto'
import { ReadSharing } from './read-sharing'
import { VaultAccess } from './vault-access'
import type { PrivateItem, usePrivateSession } from './private-session'

type Vault = ReturnType<typeof usePrivateSession>
export const privatePrefix = 'private-'
export const newPrivate = privatePrefix + 'new'
type Api = (path: string, body?: unknown, method?: string) => Promise<any>
type Providers = Record<string, { name: string }>

export const go = (path: string) => history.pushState(null, '', path)
const failure = (e: unknown) =>
  e instanceof DOMException ? 'Could not unlock or authenticate this vault item.' : (e as Error).message

// Unlocking is one line above the list; the rest of the vault stays usable.
export function PrivateUnlock({ vault, request }: { vault: Vault; request: Api }) {
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  const { page, key } = vault
  if (vault.failed) return <p role="alert">Could not load your private vault.</p>
  if (!page) return null
  if (key)
    return (
      <div className="privateBar">
        <span>Private items are unlocked.</span>
        <button onClick={vault.lock}>Lock</button>
      </div>
    )
  if (!page.check)
    return (
      <div className="privateBar">
        <a href="/settings/security">Set up your private vault</a>
      </div>
    )
  const two = page.scheme !== 'raw-v1'
  return (
    <>
    <form
      className="privateBar"
      aria-label="Unlock private items"
      onSubmit={async (e) => {
        e.preventDefault()
        const f = new FormData(e.currentTarget)
        setBusy(true)
        setError('')
        try {
          await vault.unlock(String(f.get('key')).trim(), String(f.get('passphrase')), '')
        } catch (x) {
          setError(x instanceof DOMException ? 'That did not unlock your private vault.' : (x as Error).message)
        }
        setBusy(false)
      }}
    >
      <input type="password" name="key" aria-label="Private vault key" placeholder="Private vault key" required autoComplete="off" />
      {two && (
        <input type="password" name="passphrase" aria-label="Vault passphrase" placeholder="Passphrase" required autoComplete="current-password" />
      )}
      <button disabled={busy}>Unlock</button>
      {error && <p role="alert">{error}</p>}
    </form>
    {page.scheme === privateScheme && (
      <VaultAccess api={request} page={page} locked open={vault.open} />
    )}
    </>
  )
}

export function PrivateRow({ item, current }: { item: PrivateItem; current: boolean }) {
  return (
    <div className="vaultRowWrap">
      <a
        id={'row-' + privatePrefix + item.id}
        className="vaultRow"
        aria-current={current ? 'page' : undefined}
        href={'/vault/' + privatePrefix + item.id}
        onClick={(e) => {
          if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
          e.preventDefault()
          go(e.currentTarget.href)
        }}
      >
        <ItemMark id={item.id} />
        <span className="rowText">
          <strong>{item.title}</strong>
          <small>
            <span className="tag">Private</span>
          </small>
        </span>
        {/* The column other rows give to their date. */}
        <time />
        <ChevronRight size={17} />
      </a>
    </div>
  )
}

// `delegated` reads the workspace again, so that a new gateway copy can be opened.
type Shared = { vault: Vault; request: Api; providers: Providers; delegated: () => Promise<unknown> }

export function PrivateDetail({ id, ...shared }: Shared & { id: string }) {
  const { vault } = shared
  const item = vault.items.find((i) => privatePrefix + i.id === id)
  return (
    <div className="vaultContent reader">
      <a
        className="backlink"
        href="/vault"
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey) return
          e.preventDefault()
          go('/vault')
        }}
      >
        <ArrowLeft size={16} />
        Back to vault
      </a>
      {/* What is typed or revealed lives below, so locking the vault discards it. */}
      {id === newPrivate && vault.key ? (
        <NewPrivate {...shared} />
      ) : item ? (
        <Record {...shared} item={item} />
      ) : vault.key ? (
        <p role="status">This item is not here.</p>
      ) : (
        // Unlocking is here too: on a narrow screen the list and its bar are not shown beside an item.
        <>
          <h2>{id === newPrivate ? 'New private item' : 'Private item'}</h2>
          {vault.page?.check && <p role="status">Unlock your private vault to open this item.</p>}
          <PrivateUnlock vault={vault} request={shared.request} />
        </>
      )}
    </div>
  )
}

// One action at a time, with what it said.
function useAction() {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [said, say] = useState('')
  async function act(fn: () => Promise<void>) {
    setBusy(true)
    setError('')
    say('')
    try {
      await fn()
    } catch (e) {
      setError(failure(e))
    } finally {
      setBusy(false)
    }
  }
  const form = (fn: (f: FormData) => Promise<void>) => (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    void act(() => fn(f))
  }
  return {
    busy,
    act,
    form,
    say,
    messages: (
      <>
        {error && <p role="alert">{error}</p>}
        <span role="status">{said}</span>
      </>
    ),
  }
}

function Fields({ title, secret }: { title?: string; secret?: string }) {
  return (
    <>
      <label>
        Item name
        <input name="title" defaultValue={title} maxLength={200} required />
      </label>
      <label>
        Secret
        <input name="secret" type="password" defaultValue={secret} maxLength={8000} autoComplete="new-password" required />
      </label>
    </>
  )
}

function NewPrivate({ vault, request }: Shared) {
  const { busy, form, messages } = useAction()
  const [ticket, setTicket] = useState('')
  if (ticket)
    return (
      <section className="readerCard">
        <p>
          Give this receipt to the CLI operator. It can finish saving only this encrypted item for five minutes. Keep
          this web session signed in.
        </p>
        <CopyableValue value={ticket} what="receipt" />
        <button onClick={() => go('/vault')}>Hide receipt</button>
      </section>
    )
  return (
    <section className="readerCard">
      <h2>New private item</h2>
      <form
        onSubmit={form(async (f) => {
          const id = crypto.randomUUID()
          const value = await vault.seal(id, String(f.get('title')), String(f.get('secret')))
          const generation = vault.page.generation
          if (f.get('delivery') === 'cli') {
            setTicket((await request('profile/vault/deposits', { id, value, generation })).ticket)
            return
          }
          await request('profile/vault/items', { id, value, revision: 0, generation })
          await vault.turn()
          go('/vault/' + privatePrefix + id)
        })}
      >
        <Fields />
        <label>
          <input type="checkbox" name="delivery" value="cli" />
          Prepare a one-time CLI deposit
        </label>
        <button disabled={busy}>Save private item</button>
      </form>
      {messages}
    </section>
  )
}

function Record({ vault, request, providers, delegated, item }: Shared & { item: PrivateItem }) {
  const [value, setValue] = useState<string>(),
    [editing, setEditing] = useState<string>(),
    [mode, setMode] = useState<'' | 'delegate' | 'delete'>(''),
    // A gateway copy was made and the screen has not been read again since.
    [unread, setUnread] = useState(false)
  const { busy, act, form, say, messages } = useAction()
  // Only reads, so it can be tried again. The workspace comes first: the copy's link must have somewhere to lead.
  async function readCopy() {
    await delegated()
    await vault.turn()
    setUnread(false)
  }
  // A revealed value hides itself, and never outlives the key.
  useEffect(() => {
    if (value === undefined) return
    const timer = setTimeout(() => setValue(undefined), 30000)
    return () => clearTimeout(timer)
  }, [value])
  async function open(copy: boolean) {
    say('')
    try {
      const secret = await vault.value(item)
      if (!copy) return setValue(secret)
      await navigator.clipboard.writeText(secret)
      say('Value copied')
    } catch {
      say(copy ? 'Copy failed' : 'Could not open this item.')
    }
  }
  return (
    <>
      <div className="vaultIntro recordHeader">
        <ItemMark id={item.id} />
        <div>
          <div className="vaultTab">
            <KeyRound size={16} />
            Private item
          </div>
          <h1>{item.title}</h1>
          <p>Only you. Agents cannot read it.</p>
        </div>
      </div>
      <div className="recordLayout">
        <section className="readerCard">
          <div className="field">
            <label>
              <KeyRound size={15} /> Stored value
            </label>
            <code aria-label={value === undefined ? 'Value hidden' : 'Revealed value'} className={value === undefined ? 'masked' : ''}>
              {value ?? '••••  ••••  ••••'}
            </code>
            <div className="fieldActions">
              <button onClick={() => (value === undefined ? void open(false) : setValue(undefined))}>
                {value === undefined ? <Eye size={16} /> : <EyeOff size={16} />} {value === undefined ? 'Reveal' : 'Hide'}
              </button>
              <button onClick={() => void open(true)}>
                <Copy size={16} />
                Copy
              </button>
            </div>
          </div>
        </section>
        <section className="recordContext">
          {item.connections.length > 0 && (
            <div className="whoCanUse">
              <h2>Gateway copies</h2>
              {item.connections.map((c) => (
                <a
                  key={c.id}
                  href={'/vault/' + c.id}
                  onClick={(e) => {
                    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
                    e.preventDefault()
                    go('/vault/' + c.id)
                  }}
                >
                  {c.label}
                </a>
              ))}
            </div>
          )}
          {editing === undefined ? (
            <button disabled={busy} onClick={() => act(async () => setEditing(await vault.value(item)))}>
              Edit item
            </button>
          ) : (
            <form
              onSubmit={form(async (f) => {
                const sealed = await vault.seal(item.id, String(f.get('title')), String(f.get('secret')))
                await request('profile/vault/items', {
                  id: item.id,
                  value: sealed,
                  revision: item.revision,
                  generation: vault.page.generation,
                })
                await vault.turn()
                setValue(undefined)
                setEditing(undefined)
                say('Private item saved')
              })}
            >
              <Fields title={item.title} secret={editing} />
              <div className="fieldActions">
                <button type="button" disabled={busy} onClick={() => setEditing(undefined)}>
                  Cancel
                </button>
                <button disabled={busy}>Save private item</button>
              </div>
            </form>
          )}
          {vault.page.scheme === privateScheme && (
            <ReadSharing
              api={request}
              vault={vault.key!}
              tenant={vault.page.tenant}
              profile={vault.page.profile}
              item={item}
              secret={() => vault.value(item)}
            />
          )}
          {mode === 'delegate' ? (
            <form
              onSubmit={form(async (f) => {
                const sealed = await sealInput(await vault.value(item), await request('admin/intake', {}))
                await request('admin/connections', {
                  private_source: item.id,
                  ownership: 'personal',
                  provider: f.get('provider'),
                  label: f.get('label'),
                  external_identity: f.get('account'),
                  sealed,
                })
                // Made: nothing after this may offer to make it again.
                setMode('')
                setUnread(true)
                say('Gateway copy created. Give each agent its own agent access.')
                await readCopy()
              })}
            >
              <h2>Delegate {item.title}</h2>
              <p>
                The gateway will hold a decryptable copy for unattended use. Later edits to this private item do not
                rotate that copy. Revoke it under Connections.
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
                The running gateway can decrypt this delegated copy to call the provider. Revoking an agent stops its
                future calls. Rotate the provider credential if the gateway was compromised.
              </p>
              <button disabled={busy}>Authorize gateway copy</button>
              <button type="button" onClick={() => setMode('')}>
                Cancel
              </button>
            </form>
          ) : unread ? (
            <button disabled={busy} onClick={() => act(readCopy)}>
              Show the new copy
            </button>
          ) : (
            <button onClick={() => setMode('delegate')}>Delegate to gateway</button>
          )}
          {!item.connections.length && (
            <details className="itemMenu">
              <summary>
                <MoreHorizontal size={16} />
                More actions
              </summary>
              {mode === 'delete' ? (
                <>
                  <p>Delete {item.title} from your private vault?</p>
                  <button
                    disabled={busy}
                    onClick={() =>
                      act(async () => {
                        const g = vault.page.generation
                        await request('profile/vault/items/' + item.id + (g ? '?generation=' + g : ''), undefined, 'DELETE')
                        await vault.turn()
                        go('/vault')
                      })
                    }
                  >
                    Confirm deletion
                  </button>
                  <button onClick={() => setMode('')}>Cancel</button>
                </>
              ) : (
                <button onClick={() => setMode('delete')}>Delete item…</button>
              )}
            </details>
          )}
          {messages}
        </section>
      </div>
    </>
  )
}

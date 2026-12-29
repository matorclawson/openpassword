'use client'
// Private items as the vault screen shows them: the same rows and pane as any item, opened by a key that stays here.
import { useEffect, useState } from 'react'
import { ArrowLeft, ChevronRight, Copy, Eye, EyeOff, KeyRound } from 'lucide-react'
import { ItemMark } from './item-mark'
import type { PrivateItem, usePrivateSession } from './private-session'

type Vault = ReturnType<typeof usePrivateSession>
export const privatePrefix = 'private-'

// Unlocking is one line above the list; the rest of the vault stays usable.
export function PrivateUnlock({ vault }: { vault: Vault }) {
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
        <a href="/vault/private">Set up your private vault</a>
      </div>
    )
  const two = page.scheme !== 'raw-v1'
  return (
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
      <a href="/vault/private">Other ways</a>
      {error && <p role="alert">{error}</p>}
    </form>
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
          history.pushState(null, '', e.currentTarget.href)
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

export function PrivateDetail({ vault, id }: { vault: Vault; id: string }) {
  const item = vault.items.find((i) => privatePrefix + i.id === id)
  const [value, setValue] = useState<string>(),
    [said, say] = useState('')
  // A revealed value hides itself, and never outlives the key.
  useEffect(() => {
    if (value === undefined) return
    const timer = setTimeout(() => setValue(undefined), 30000)
    return () => clearTimeout(timer)
  }, [value])
  async function open(copy: boolean) {
    say('')
    try {
      const secret = await vault.value(item!)
      if (!copy) return setValue(secret)
      await navigator.clipboard.writeText(secret)
      say('Value copied')
    } catch {
      say(copy ? 'Copy failed' : 'Could not open this item.')
    }
  }
  return (
    <div className="vaultContent reader">
      <a
        className="backlink"
        href="/vault"
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey) return
          e.preventDefault()
          history.pushState(null, '', '/vault')
        }}
      >
        <ArrowLeft size={16} />
        Back to vault
      </a>
      {!item ? (
        <p role="status">{vault.key ? 'This item is not here.' : 'Unlock your private vault to open this item.'}</p>
      ) : (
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
              <span role="status">{said}</span>
            </div>
          </section>
          <a className="auditLink" href="/vault/private">
            Edit, share or delete
          </a>
        </>
      )}
    </div>
  )
}

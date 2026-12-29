'use client'
// An open private vault: the key stays in this browser, and what the server holds is read and written through it.
// Every screen that shows private items goes through here.
import { useEffect, useState } from 'react'
import {
  decryptPrivate,
  derivePrivateKey,
  encryptPrivate,
  importVaultKey,
  openPrivateValue,
  privateScheme,
  sealPrivateItem,
} from './private-crypto'

type Api = (path: string, body?: unknown, method?: string) => Promise<any>
export type PrivateItem = {
  id: string
  revision: number
  title: string
  itemKey?: string
  protectedValue: string
  connections: { id: string; label: string }[]
}
const context = (p: any, id: string) => JSON.stringify(['OpenPassword.private.v1', p.tenant, p.profile, id])
const proof = 'OpenPassword private vault'

export function usePrivateSession(request: Api) {
  const [page, setPage] = useState<any>(),
    [key, setKey] = useState<CryptoKey>(),
    [items, setItems] = useState<PrivateItem[]>([]),
    [failed, setFailed] = useState(false)
  useEffect(() => {
    request('profile/vault')
      .then(setPage)
      .catch(() => setFailed(true))
  }, [request])

  // Shows one page of the directory with a key that opens the vault's proof; any other key changes nothing.
  async function show(k: CryptoKey, p: any) {
    if ((await decryptPrivate(k, context(p, 'unlock'), p.check)) !== proof) throw Error('Unlock failed')
    const rows: PrivateItem[] = await Promise.all(
      p.items.map(async (i: any) => ({
        ...JSON.parse(await decryptPrivate(k, context(p, i.id), i.value)),
        id: i.id,
        revision: i.revision,
        connections: i.connections,
      })),
    )
    setPage(p)
    setItems(rows)
    setKey(k)
  }
  const read = async (after?: string) => request('profile/vault' + (after ? '?after=' + after : ''))
  // `created` is the new key the person was shown, when there is no vault yet.
  async function unlock(entered: string, passphrase: string, created: string) {
    if (page.check && page.scheme && !['raw-v1', privateScheme].includes(page.scheme))
      throw Error('Update the client to open this vault format')
    const k =
      !page.check || page.scheme === privateScheme
        ? await derivePrivateKey(entered, passphrase, page.tenant, page.profile)
        : await importVaultKey(entered)
    if (!page.check) {
      if (entered !== created) throw Error('Enter the key you saved')
      await request('profile/vault', { scheme: privateScheme, check: await encryptPrivate(k, context(page, 'unlock'), proof) })
    }
    await show(k, await read())
  }
  // An item's secret, opened only when asked for.
  const value = (item: PrivateItem) => openPrivateValue(key!, context(page, 'value/' + item.id), item)
  const seal = (id: string, title: string, secret: string) =>
    sealPrivateItem(key!, context(page, id), context(page, 'value/' + id), title, secret)

  return {
    page,
    key,
    items,
    failed,
    unlock,
    value,
    seal,
    open: async (k: CryptoKey) => show(k, await read()),
    turn: async (after?: string) => show(key!, await read(after)),
  }
}

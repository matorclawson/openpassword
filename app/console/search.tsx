'use client'
// Search and jump: the pages, the vault's items, connected accounts and services, and agents. Everything is scored
// here in the browser over what the console may already read; no search request leaves it.
import { useCallback, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { useRouter } from 'next/navigation'
import { Search as SearchIcon } from 'lucide-react'
import { request } from './api'
import { paths, spaces, type Tab } from './nav'
import type { Workspace } from './types'

type Entry = { kind: string; label: string; detail: string; href: string }

// How well `typed` names `text`; null when it does not. A word's start beats letters in order, which beats one typo.
export function score(typed: string, text: string): number | null {
  const q = typed.trim().toLowerCase(),
    t = text.toLowerCase()
  if (!q) return 0
  // The whole name outranks a longer one that starts the same way.
  if (t === q) return 2000
  const at = t.indexOf(q)
  if (at >= 0) return 1000 - at + (at === 0 || /[\s\-_./]/.test(t[at - 1]) ? 500 : 0)
  const inOrder = (needle: string) => {
    let from = 0,
      gaps = 0
    for (const letter of needle) {
      const next = t.indexOf(letter, from)
      if (next < 0) return null
      gaps += next - from
      from = next + 1
    }
    return gaps
  }
  const gaps = inOrder(q)
  if (gaps !== null && gaps <= q.length * 3) return 400 - gaps
  if (q.length < 4) return null
  for (let i = 0; i < q.length; i++) {
    const without = inOrder(q.slice(0, i) + q.slice(i + 1))
    if (without !== null && without <= 2) return 100 - without
  }
  return null
}

const ownerPages: Tab[] = ['Team', 'People', 'Computers', 'Applications']
const pageNames: Partial<Record<Tab, string>> = { 'Agent access': 'Agents & Access', Workspace: 'General' }

function pages(owner: boolean): Entry[] {
  return spaces.flatMap((space) =>
    space.pages
      .filter((page) => owner || !ownerPages.includes(page))
      .map((page) => ({ kind: 'Page', label: pageNames[page] ?? page, detail: space.name, href: paths[page] })),
  )
}

export const openSearch = () => window.dispatchEvent(new Event('openpassword-search'))

export function Search({ w }: { w: Workspace }) {
  const router = useRouter()
  const dialog = useRef<HTMLDialogElement>(null)
  const [shown, show] = useState(false),
    [typed, setTyped] = useState(''),
    [chosen, choose] = useState(0),
    [records, setRecords] = useState<Entry[]>([]),
    [failed, setFailed] = useState(false)

  const load = useCallback(async () => {
    setFailed(false)
    const found: Entry[] = []
    try {
      for (let page = 1; page <= 100; page++) {
        const list = await request('admin/items?q=&page=' + page)
        for (const item of list.rows)
          found.push({ kind: 'Item', label: item.title, detail: item.username, href: '/vault/' + item.id })
        if (!list.rows.length || page * 30 >= list.total) break
      }
      if (w.role === 'owner')
        for (const service of await request('admin/mcp'))
          found.push({ kind: 'Service', label: service.label, detail: new URL(service.url).host, href: '/vault/' + service.id })
    } catch {
      setFailed(true)
    }
    setRecords(found)
  }, [w.role])

  useEffect(() => {
    const open = () => {
      if (document.querySelector('dialog:modal')) return
      if (document.querySelector('[data-unsaved]') && !confirm('Discard the changes you have not saved?')) return
      // Emptied before it shows, so the first key lands in an empty box.
      flushSync(() => {
        show(true)
        setTyped('')
        choose(0)
      })
      dialog.current?.showModal()
      void load()
    }
    window.addEventListener('openpassword-search', open)
    return () => window.removeEventListener('openpassword-search', open)
  }, [load])
  // Records of the workspace just left are not offered in the next.
  useEffect(() => setRecords([]), [w.tenant])

  const all: Entry[] = [
    ...records,
    ...w.connections
      .filter((c) => c.active)
      .map((c) => ({ kind: 'Account', label: c.label, detail: c.identity ?? '', href: '/vault/' + c.id })),
    ...w.grants
      .filter((g) => g.active)
      .map((g) => ({ kind: 'Agent', label: g.label, detail: g.host ?? '', href: '/agents#' + g.id })),
    ...pages(w.role === 'owner'),
  ]
  const found = all
    .map((entry) => {
      const label = score(typed, entry.label),
        detail = typed ? score(typed, entry.detail) : null
      return { entry, rank: label !== null ? label + 1 : detail !== null ? detail / 2 : null }
    })
    .filter((x): x is { entry: Entry; rank: number } => x.rank !== null)
    .sort((a, b) => (typed ? b.rank - a.rank : 0))
    .slice(0, 12)
  const current = Math.min(chosen, Math.max(0, found.length - 1))

  function go(entry: Entry) {
    dialog.current?.close()
    router.push(entry.href)
  }
  return (
    <dialog ref={dialog} className="palette" aria-label="Search" onClose={() => {
      // A browser may deliver this after the search was opened again; that opening keeps what it shows.
      if (!dialog.current?.open) show(false)
    }}>
      <input
        role="combobox"
        aria-label="Search pages, vault items and agents"
        aria-expanded="true"
        aria-controls="palette-results"
        aria-activedescendant={found.length ? 'palette-' + current : undefined}
        placeholder="Search vault, agents, pages"
        autoComplete="off"
        value={typed}
        onChange={(e) => {
          setTyped(e.target.value)
          choose(0)
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            if (found.length) choose((current + (e.key === 'ArrowDown' ? 1 : found.length - 1)) % found.length)
          } else if (e.key === 'Enter' && found[current]) {
            e.preventDefault()
            go(found[current].entry)
          }
        }}
      />
      <ul id="palette-results" role="listbox" aria-label="Results">
        {/* Nothing sits in the page while the search is closed. */}
        {shown && found.map(({ entry }, i) => (
          <li
            key={entry.kind + entry.href + entry.label}
            id={'palette-' + i}
            role="option"
            aria-selected={i === current}
            onMouseMove={() => choose(i)}
            onClick={() => go(entry)}
          >
            <span>
              <strong>{entry.label}</strong>
              <small>{entry.detail}</small>
            </span>
            <code>{entry.kind}</code>
          </li>
        ))}
      </ul>
      {!found.length && <p role="status">Nothing matches.</p>}
      {failed && <p role="alert">Some records could not be read, so this list is incomplete.</p>}
    </dialog>
  )
}

export function SearchTrigger() {
  return (
    <button type="button" className="searchTrigger" aria-label="Search" onClick={openSearch}>
      <SearchIcon size={15} />
      <span>Search vault, agents…</span>
      <kbd>⌘K</kbd>
    </button>
  )
}

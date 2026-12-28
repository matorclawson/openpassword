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

const ownerPages: Tab[] = ['Team', 'People', 'Computers', 'Applications', 'Updates']
const pageNames: Partial<Record<Tab, string>> = { 'Agent access': 'Agents & Access', Workspace: 'General' }

function pages(owner: boolean): Entry[] {
  return spaces.flatMap((space) =>
    space.pages
      .filter((page) => owner || !ownerPages.includes(page))
      .map((page) => ({ kind: 'Page', label: pageNames[page] ?? page, detail: space.name, href: paths[page] })),
  )
}

// A result is the same one however the list around it moves.
const same = (entry: Entry) => entry.kind + ' ' + entry.href

export const openSearch = () => window.dispatchEvent(new Event('openpassword-search'))

export function Search({ w }: { w: Workspace }) {
  const router = useRouter()
  const dialog = useRef<HTMLDialogElement>(null)
  const [shown, show] = useState(false),
    [typed, setTyped] = useState(''),
    [chosen, choose] = useState<string | null>(null),
    [records, setRecords] = useState<Entry[]>([]),
    [reading, setReading] = useState(false),
    [failed, setFailed] = useState(false)
  // Only the latest read may answer: an earlier one can belong to a workspace since left.
  const latest = useRef(0)

  const load = useCallback(async () => {
    const read = ++latest.current
    setFailed(false)
    setReading(true)
    const found: Entry[] = []
    try {
      for (let page = 1; ; page++) {
        const list = await request('admin/items?q=&page=' + page)
        if (read !== latest.current) return
        for (const item of list.rows)
          found.push({ kind: 'Item', label: item.title, detail: item.username, href: '/vault/' + item.id })
        if (!list.rows.length || page * 30 >= list.total) break
      }
      if (w.role === 'owner')
        for (const service of await request('admin/mcp'))
          found.push({ kind: 'Service', label: service.label, detail: new URL(service.url).host, href: '/vault/' + service.id })
    } catch {
      if (read === latest.current) setFailed(true)
    }
    if (read !== latest.current) return
    setRecords(found)
    setReading(false)
  }, [w.role])

  useEffect(() => {
    const open = () => {
      if (document.querySelector('dialog:modal')) return
      if (document.querySelector('[data-unsaved]') && !confirm('Discard the changes you have not saved?')) return
      // Emptied before it shows, so the first key lands in an empty box.
      flushSync(() => {
        show(true)
        setTyped('')
        choose(null)
      })
      dialog.current?.showModal()
      void load()
    }
    window.addEventListener('openpassword-search', open)
    return () => window.removeEventListener('openpassword-search', open)
  }, [load])
  // Records of the workspace just left are not offered in the next.
  useEffect(() => {
    latest.current++
    setRecords([])
    setReading(false)
  }, [w.tenant])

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
  const ranked = all
    .map((entry) => {
      const label = score(typed, entry.label),
        detail = typed ? score(typed, entry.detail) : null
      return { entry, rank: label !== null ? label + 1 : detail !== null ? detail / 2 : null }
    })
    .filter((x): x is { entry: Entry; rank: number } => x.rank !== null)
    .sort((a, b) => (typed ? b.rank - a.rank : 0))
  // The highlighted result stays highlighted while records arrive, so Enter goes where it showed.
  const held = ranked.find((x) => same(x.entry) === chosen)
  const found = ranked.slice(0, 12)
  if (held && !found.includes(held)) found[found.length - 1] = held
  if (shown && typed && !held && found.length) choose(same(found[0].entry))
  // Nothing is highlighted until something is typed or moved to: there is no choice to keep yet.
  const current = held ? found.indexOf(held) : typed && found.length ? 0 : -1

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
        aria-activedescendant={current >= 0 ? 'palette-' + current : undefined}
        placeholder="Search vault, agents, pages"
        autoComplete="off"
        value={typed}
        onChange={(e) => {
          setTyped(e.target.value)
          choose(null)
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            if (!found.length) return
            const down = e.key === 'ArrowDown'
            const next =
              current < 0 ? (down ? 0 : found.length - 1) : (current + (down ? 1 : found.length - 1)) % found.length
            choose(same(found[next].entry))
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
            onMouseMove={() => choose(same(entry))}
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
      {reading ? (
        <p role="status">Still reading the vault…</p>
      ) : (
        !found.length && <p role="status">Nothing matches.</p>
      )}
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

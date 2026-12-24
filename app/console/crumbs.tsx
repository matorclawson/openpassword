'use client'
// The trail to the page on screen, following its address: space, page, item, then the item's history.
import { useEffect, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { paths, spaces, type Tab } from './nav'

const names: Partial<Record<Tab, string>> = { 'Agent access': 'Agents & Access', Workspace: 'General' }

// The chosen item's name, as its own heading says it; the pane loads after the address changes.
function useItemName(item: string) {
  const [name, set] = useState('')
  useEffect(() => {
    set('')
    if (!item) return
    const read = () =>
      set(
        document
          .querySelector('.vaultPane :is(.recordHeader h1, .serviceHead :is(h1, h2))')
          ?.textContent?.trim() ?? '',
      )
    const observer = new MutationObserver(read)
    observer.observe(document.querySelector('.desk')!, { childList: true, subtree: true })
    read()
    return () => observer.disconnect()
  }, [item])
  return name
}

export function Crumbs({ tab, pathname }: { tab: Tab; pathname: string }) {
  const [, root, item = '', sub] = pathname.split('/'),
    id = root === 'vault' && item !== 'private' ? item : '',
    name = useItemName(id)
  const space = spaces.find((s) => s.pages.includes(tab))!
  const trail: [string, string][] = [[space.name, paths[space.home]]]
  if (space.pages.length > 1 && (tab !== space.home || space.name === 'Settings'))
    trail.push([names[tab] ?? tab, paths[tab]])
  if (id) trail.push([name || 'Item', '/vault/' + id])
  if (id && sub === 'history') trail.push(['History', pathname])
  if (root === 'approvals' && item) trail.push(['Request', pathname])
  return (
    <nav className="crumbs" aria-label="Breadcrumb" data-deep={trail.length > 1}>
      <ol>
        {trail.map(([label, href], i) => (
          <li key={href}>
            {i > 0 && <ChevronRight size={13} aria-hidden="true" />}
            <a href={href} aria-current={i === trail.length - 1 ? 'page' : undefined}>
              {label}
            </a>
          </li>
        ))}
      </ol>
    </nav>
  )
}

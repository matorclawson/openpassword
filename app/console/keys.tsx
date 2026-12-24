'use client'
// The console's keyboard shortcuts and the sheet that lists them.
import { useEffect, useRef } from 'react'
import { X } from 'lucide-react'

const searchBox = () =>
  [...document.querySelectorAll<HTMLInputElement>('.desk input[aria-label^="Search"]')].find(
    (i) => i.offsetParent,
  )

export function Keys({ search }: { search: () => void }) {
  const sheet = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    function key(e: KeyboardEvent) {
      const command = (e.metaKey || e.ctrlKey) && e.key === 'k'
      if (!command && (e.metaKey || e.ctrlKey || e.altKey)) return
      if (!command && e.key !== '/' && e.key !== '?') return
      const typing = (e.target as HTMLElement).closest?.('input, textarea, select')
      if (document.querySelector('dialog[open]') || (!command && typing)) return
      e.preventDefault()
      // Cmd/Ctrl+K searches everything from anywhere; / stays with the page's own box when it has one.
      if (e.key === '?') sheet.current?.showModal()
      else if (!command && searchBox()) searchBox()!.focus()
      else search()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [search])
  return (
    <dialog ref={sheet} className="shortcuts" aria-labelledby="shortcuts-title">
      <div className="dialogHead">
        <h2 id="shortcuts-title">Keyboard shortcuts</h2>
        <button type="button" aria-label="Close" onClick={() => sheet.current?.close()}>
          <X size={18} />
        </button>
      </div>
      <dl>
        <dt>
          <kbd>⌘</kbd> <kbd>K</kbd> or <kbd>Ctrl</kbd> <kbd>K</kbd>
        </dt>
        <dd>Search and jump to a page, item or agent</dd>
        <dt>
          <kbd>/</kbd>
        </dt>
        <dd>Search this page, or everything</dd>
        <dt>
          <kbd>Esc</kbd>
        </dt>
        <dd>Close a dialog or drawer</dd>
        <dt>
          <kbd>?</kbd>
        </dt>
        <dd>Show this list</dd>
      </dl>
    </dialog>
  )
}

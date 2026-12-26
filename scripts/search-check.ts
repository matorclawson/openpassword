import assert from 'node:assert/strict'
import type { Page } from 'playwright-core'

// The vault is answered by the page here, so its size and the moment it arrives are the check's to choose.
export async function checkSearch(p: Page, origin: string) {
  const items = /admin\/items\?q=&page=(\d+)/
  const rows = (titles: string[], from: number) =>
    titles.map((title, i) => ({ id: 'search-' + (from + i), title, username: '' }))
  const box = p.getByRole('combobox', { name: 'Search pages, vault items and agents' })
  // The page's own pickers have options too: only the results count.
  const results = p.getByRole('listbox', { name: 'Results' })
  const selected = results.getByRole('option', { selected: true })
  const open = async () => {
    await p.getByRole('button', { name: 'Search', exact: true }).click()
    await box.waitFor()
  }

  let release = () => {}
  const held = new Promise<void>((ok) => (release = ok))
  await p.route(items, async (route) => {
    await held
    await route.fulfill({ json: { rows: rows(['About'], 0), total: 1, page: 1 } })
  })
  await open()
  await box.fill('About')
  assert.match(await selected.innerText(), /About[\s\S]*Page/i)
  release()
  // The item of the same name arrives above the page that was highlighted.
  await results.getByRole('option').filter({ hasText: 'Item' }).waitFor()
  assert.match(await selected.innerText(), /About[\s\S]*Page/i)
  await box.press('Enter')
  await p.waitForURL(origin + '/settings/about')
  await p.unroute(items)

  await p.route(items, async (route) => {
    const page = Number(items.exec(route.request().url())![1])
    const from = (page - 1) * 30
    const titles = Array.from({ length: Math.min(30, 3001 - from) }, (_, i) =>
      from + i === 3000 ? 'Zebra needle' : 'Filler ' + (from + i),
    )
    await route.fulfill({ json: { rows: rows(titles, from), total: 3001, page } })
  })
  await open()
  await box.fill('Zebra needle')
  await results.getByRole('option').filter({ hasText: 'Zebra needle' }).waitFor()
  await box.press('Escape')
  await p.unroute(items)
  await p.goto(origin + '/overview')
  await p.getByRole('heading', { name: 'Overview', exact: true }).waitFor()
  console.log('Search kept its highlight while records arrived and found an item on the 101st page.')
}

// Keyboard shortcuts, the Esc guard on a typed dialog, and the breadcrumb, in a real browser. It expects a signed-in
// owner and leaves the page on /settings/security.
import assert from 'node:assert/strict'
import type { Page } from 'playwright-core'

export async function checkShortcuts(page: Page, origin: string) {
  await page.goto(origin + '/settings/security')
  const trail = page.getByRole('navigation', { name: 'Breadcrumb' })
  await trail.getByRole('link', { name: 'Security' }).waitFor()
  assert.equal(await trail.getByRole('link', { name: 'Settings' }).getAttribute('href'), '/settings')

  await page.keyboard.press('?')
  const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
  await sheet.waitFor()
  await page.keyboard.press('Escape')
  await sheet.waitFor({ state: 'hidden' })

  // A page with no search of its own opens the vault's.
  await page.keyboard.press('/')
  await page.waitForURL(origin + '/vault')
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('aria-label') === 'Search vault items',
  )

  // Esc asks before it throws away typed input, and keeps the dialog when the answer is no.
  await page.goto(origin + '/settings/people')
  await page.getByRole('button', { name: 'Add member' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('input:not([type="hidden"])').first().fill('typed')
  let asked = ''
  page.once('dialog', (d) => {
    asked = d.message()
    void d.dismiss()
  })
  await page.keyboard.press('Escape')
  await page.waitForTimeout(200)
  assert.equal(asked, 'Discard what you typed?')
  assert.equal(await dialog.isVisible(), true)
  page.once('dialog', (d) => void d.accept())
  await dialog.getByRole('button', { name: 'Close' }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.goto(origin + '/settings/security')
}

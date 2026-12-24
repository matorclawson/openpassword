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

  // A page with no search of its own opens search-and-jump, which finds a page by a mistyped name and goes there.
  await page.keyboard.press('/')
  const palette = page.getByRole('dialog', { name: 'Search' })
  await palette.waitFor()
  await page.keyboard.type('secrity')
  await palette.getByRole('option', { name: /Security/ }).waitFor()
  await page.keyboard.press('Escape')
  await palette.waitFor({ state: 'hidden' })
  await page.keyboard.press('Control+k')
  await palette.waitFor()
  await page.keyboard.type('private vault')
  await palette
  await palette
    .getByRole('option', { name: /Private vault/, selected: true })
    .waitFor()
    .catch(async (error) => {
      console.log('search showed: ' + JSON.stringify(await palette.innerText()))
      console.log('typed: ' + (await palette.getByRole('combobox').inputValue()))
      throw error
    })
  await page.keyboard.press('Enter')
  await page.waitForURL(origin + '/vault/private')

  // Esc asks before it throws away typed input, and keeps the dialog when the answer is no.
  await page.goto(origin + '/settings/people')
  await page.getByRole('button', { name: 'Add member' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('input:not([type="hidden"])').first().fill('typed')
  // The question is recorded and answered here: a native confirm() in the gate host's headless Chrome ends the run
  // with a crash some steps later.
  await page.evaluate("window.confirm = (m) => ((window.asked = m), false)")
  await page.keyboard.press('Escape')
  await page.waitForFunction("window.asked === 'Discard what you typed?'")
  assert.equal(await dialog.isVisible(), true)
  // The close button asks the same question.
  await page.evaluate("window.asked = ''")
  await dialog.getByRole('button', { name: 'Close' }).click()
  await page.waitForFunction("window.asked === 'Discard what you typed?'")
  assert.equal(await dialog.isVisible(), true)
  await page.evaluate("window.confirm = () => true")
  await dialog.getByRole('button', { name: 'Close' }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.goto(origin + '/settings/security')
}

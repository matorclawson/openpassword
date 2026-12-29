// Checks and captures for the screens a person meets before anything is set up.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Locator, Page } from 'playwright-core'

// Saves one screen in both palettes when OPENPASSWORD_SCREEN_CAPTURES names a directory.
// A screen laid over the page is captured as the window shows it.
export async function captureBoth(page: Page, name: string, fullPage = true) {
  const dir = process.env.OPENPASSWORD_SCREEN_CAPTURES
  if (!dir) return
  await mkdir(dir, { recursive: true })
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    const path = join(dir, name + '-' + colorScheme + '.png')
    await page.screenshot({ path, animations: 'disabled', fullPage })
  }
  await page.emulateMedia({ colorScheme: null })
}

// One element in full, however far it runs below the window, in both color schemes.
export async function captureElement(element: Locator, name: string) {
  const dir = process.env.OPENPASSWORD_SCREEN_CAPTURES
  if (!dir) return
  await mkdir(dir, { recursive: true })
  const page = element.page()
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    await element.screenshot({
      path: join(dir, name + '-' + colorScheme + '.png'),
      animations: 'disabled',
    })
  }
  await page.emulateMedia({ colorScheme: null })
}

// Every field says whether it is needed, and a shell command appears only on the screen meant for the person who
// installed the server.
export async function checkScreen(page: Page, name: string, command = false) {
  await check(page.locator('.loginForm'), name, command)
  await captureBoth(page, name)
}

// The workspace page with everything on it opened, and the two forms it leads to.
export async function checkWorkspace(page: Page) {
  const panel = page.locator('.panel')
  await page.getByRole('heading', { name: 'Sign-in options' }).waitFor()
  await captureBoth(page, 'workspace')
  const open = (value: boolean) =>
    panel.locator('details').evaluateAll((all, value) => {
      for (const one of all) (one as HTMLDetailsElement).open = value
    }, value)
  await open(true)
  await check(panel, 'workspace', false)
  await captureBoth(page, 'workspace-opened')
  await open(false)
  const sections = page.getByRole('navigation', { name: 'Settings sections' })
  for (const [section, button, name] of [
    ['People', 'Add member', 'add-member'],
    ['Applications', 'Custom OIDC (manual)', 'register-app'],
  ]) {
    await sections.getByRole('link', { name: section, exact: true }).click()
    await page.getByRole('button', { name: button, exact: true }).click()
    const dialog = page.getByRole('dialog')
    await check(dialog, name, false)
    await captureBoth(page, name)
    await dialog.getByRole('button', { name: 'Close dialog' }).click()
  }
  await sections.getByRole('link', { name: 'General', exact: true }).click()
}

// The grant bundle page with its folded parts opened: fields marked, no commands, and on a phone the wide table scrolls
// inside the page rather than moving it.
export async function checkBundle(page: Page, name: string) {
  const bundle = page.locator('.bundle')
  await bundle.waitFor()
  await bundle.locator('details').evaluateAll((all) => {
    for (const one of all) (one as HTMLDetailsElement).open = true
  })
  await check(page.locator('.canvas'), name, false)
  await captureBoth(page, name)
  const size = page.viewportSize()
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name)
  await captureBoth(page, name + '-phone')
  if (size) await page.setViewportSize(size)
}

async function check(scope: Locator, name: string, command: boolean) {
  await scope.waitFor()
  const unmarked = await scope
    // A sign-in form's own username and password need no mark.
    .locator(
      'form input:not([readonly]):not([autocomplete="username"]):not([autocomplete="current-password"]), form select, form textarea',
    )
    .evaluateAll((fields) =>
      fields
        .filter((field) => {
          const input = field as HTMLInputElement
          // A group of choices may say it once, in its heading.
          const words =
            (input.labels?.[0]?.textContent ?? '') +
            (input.closest('fieldset')?.querySelector('legend')?.textContent ?? '')
          // Only what may be left out is marked; a required field carries no mark.
          if (/\(Required/.test(words)) return true
          if (input.type === 'checkbox' || input.type === 'radio') return false
          return !input.required && !/\((Optional|with|for)[^)]*\)/.test(words)
        })
        .map((field) => field.outerHTML),
    )
  assert.deepEqual(unmarked, [], name)
  assert.equal(
    /setup-code|sudo |\.cjs|\/var\/lib|\/opt\/|openpassword (host|pair|connect)/.test(
      await scope.innerText(),
    ),
    command,
    name,
  )
}

// The forms behind the buttons on a page, each opened, checked and closed again.
export async function checkDialog(page: Page, button: string | RegExp, name: string) {
  await page.getByRole('button', { name: button, exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('details').evaluateAll((all) => {
    for (const one of all) (one as HTMLDetailsElement).open = true
  })
  await check(dialog, name, false)
  await captureBoth(page, name)
  await dialog.getByRole('button', { name: 'Close dialog' }).click()
}

// A new installation whose host names a Google owner. The status answer stands in for those host settings.
export async function checkGoogleSetup(page: Page, origin: string) {
  const status = '**/api/auth/status'
  await page.route(status, (route) =>
    route.fulfill({
      json: {
        setup: true,
        origin,
        providers: ['google'],
        google_owner: true,
        owner_hint: 'o•••@e•••.com',
        setup_help: 'service',
      },
    }),
  )
  await page.reload()
  await page.getByRole('button', { name: 'Continue with Google' }).waitFor()
  await page.getByText('o•••@e•••.com').waitFor()
  await checkScreen(page, 'first-run-google')
  await page.getByRole('button', { name: 'Other ways to set up' }).click()
  await page.getByLabel('Setup code', { exact: true }).waitFor()
  await checkScreen(page, 'first-run-google-other', true)
  await page.getByRole('button', { name: 'Back to Google sign-in' }).click()
  await page.getByRole('button', { name: 'Continue with Google' }).waitFor()
  await page.goto(origin + '/?signin=failed')
  await page.getByRole('alert').filter({ hasText: 'That did not work' }).waitFor()
  await checkScreen(page, 'first-run-google-failed')
  await page.unroute(status)
  await page.goto(origin)
}

// Checks and captures for the screens a person meets before anything is set up.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from 'playwright-core'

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

// Every field says whether it is needed, and a shell command appears only on the screen meant for the person who
// installed the server.
export async function checkScreen(page: Page, name: string, command = false) {
  const screen = page.locator('.loginForm')
  await screen.waitFor()
  const unmarked = await screen
    .locator('form input:not([readonly]), form select, form textarea')
    .evaluateAll((fields) =>
      fields
        .filter(
          (field) =>
            !/\((Required|Optional)\)/.test(
              (field as HTMLInputElement).labels?.[0]?.textContent ?? '',
            ),
        )
        .map((field) => field.outerHTML),
    )
  assert.deepEqual(unmarked, [], name)
  assert.equal(
    /setup-code|sudo |\.cjs|\/var\/lib|\/opt\//.test(await screen.innerText()),
    command,
    name,
  )
  await captureBoth(page, name)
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
  await page.getByLabel('Setup code (Required)', { exact: true }).waitFor()
  await checkScreen(page, 'first-run-google-other', true)
  await page.getByRole('button', { name: 'Back to Google sign-in' }).click()
  await page.getByRole('button', { name: 'Continue with Google' }).waitFor()
  await page.goto(origin + '/?signin=failed')
  await page.getByRole('alert').filter({ hasText: 'That did not work' }).waitFor()
  await checkScreen(page, 'first-run-google-failed')
  await page.unroute(status)
  await page.goto(origin)
}

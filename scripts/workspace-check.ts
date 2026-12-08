// Workspaces in a real browser: a second workspace made from the switcher shows nothing of the first, switching back
// shows it again, and the owner renames and orders them from the switcher's Arrange dialog, which the switcher then
// follows. It expects the Connections page of the first workspace with the connection `connection` on it, and no
// passkey yet (owner changes then need no tap). It leaves the first workspace current and the names as they were.
import assert from 'node:assert/strict'
import type { Locator, Page } from 'playwright-core'

export async function checkWorkspaceSwitch(page: Page, origin: string, connection: string) {
  const trigger = page.getByRole('button', { name: /^Choose workspace, current / })
  const current = async () => String(await trigger.getAttribute('aria-label')).replace('Choose workspace, current ', '')
  const first = await current()
  const menuNames = async () => {
    await trigger.click()
    const names = (await page.locator('.spaceMenu button').allInnerTexts())
      .map((s) => s.trim())
      .filter((s) => s !== 'New workspace' && s !== 'Arrange workspaces')
    await page.keyboard.press('Escape')
    return names
  }
  async function switchTo(name: string) {
    await trigger.click()
    await page.locator('.spaceMenu').getByRole('button', { name, exact: true }).click()
    await page.getByRole('button', { name: 'Choose workspace, current ' + name, exact: true }).waitFor()
  }
  const shown = page.getByText(connection, { exact: true })

  // A new workspace, from the switcher.
  await trigger.click()
  await page.locator('.spaceMenu').getByRole('button', { name: 'New workspace' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Workspace name (Required)').fill('Second team')
  await dialog.getByRole('button', { name: 'Create workspace' }).click()
  await dialog.waitFor({ state: 'detached' })
  assert.deepEqual((await menuNames()).sort(), [first, 'Second team'].sort())

  // The second workspace shows nothing of the first; switching back shows it again.
  await switchTo('Second team')
  await shown.waitFor({ state: 'detached' })
  assert.equal(await shown.count(), 0)
  await switchTo(first)
  await shown.waitFor()

  // The owner renames and orders workspaces from the switcher; the switcher follows, after a reload too.
  async function arrange(steps: (d: Locator) => Promise<void>) {
    await trigger.click()
    await page.locator('.spaceMenu').getByRole('button', { name: 'Arrange workspaces' }).click()
    const d = page.getByRole('dialog')
    await steps(d)
    await d.getByRole('button', { name: 'Save names and order' }).click()
    await d.waitFor({ state: 'detached' })
  }
  await arrange(async (d) => {
    // The first is already first, so it cannot go up; the last cannot go down.
    const names = await d.locator('.arrange input').evaluateAll((xs) => xs.map((x) => (x as HTMLInputElement).value))
    assert.deepEqual(names.sort(), [first, 'Second team'].sort())
    const top = names[0] === first ? first : 'Second team'
    assert.equal(await d.getByRole('button', { name: 'Move ' + top + ' up' }).isDisabled(), true)
    if (top === first) await d.getByRole('button', { name: 'Move Second team up' }).click()
    await d.getByLabel('Name of Second team').fill('Team two')
  })
  assert.deepEqual(await menuNames(), ['Team two', first])
  await page.reload()
  await trigger.waitFor()
  assert.deepEqual(await menuNames(), ['Team two', first])
  assert.equal(await current(), first)
  // Back: the first workspace first again, and the second's name as it was.
  await arrange(async (d) => {
    await d.getByRole('button', { name: 'Move Team two down' }).click()
    await d.getByLabel('Name of Team two').fill('Second team')
  })
  assert.deepEqual(await menuNames(), [first, 'Second team'])
  await page.reload()
  await shown.waitFor()
}

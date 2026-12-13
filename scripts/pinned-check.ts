import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Page } from 'playwright-core'
import { captureBoth } from './first-run-check.ts'

// `home` holds the identity of a host that is already enrolled at `origin` and the broker's data, and `page` is signed
// in as its owner. An agent on that computer asks for access while /activity is still connecting its feed: the request
// appears pinned at the top within five seconds without a reload, the Activity tab counts it, and Give access opens
// with that request chosen. When the request expires, with no activity event, it leaves the page.
export async function checkPinnedRequests(page: Page, origin: string, home: string) {
  const env = {
    ...process.env,
    HOME: home,
    OPENPASSWORD_BROKER: origin,
    OPENPASSWORD_HOST_SOCKET: join(home, 'bridge.sock'),
  }
  // Hold the feed's first page until the request is made, so no later event announces it.
  let connect = () => {}
  const connected = new Promise<void>((ok) => (connect = ok))
  await page.route('**/api/admin/activity', async (route) => {
    await connected
    await route.continue()
  })
  await page.goto(origin + '/activity')
  await page.getByRole('navigation', { name: 'Workspace navigation' }).waitFor()
  const bridge = spawn(process.execPath, ['public/openpassword-cli.cjs', 'host', 'serve'], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let agent: ReturnType<typeof spawn> | undefined
  try {
    await once(bridge.stderr!, 'data')
    agent = spawn(process.execPath, ['public/openpassword-cli.cjs', 'pair', 'Pinned reviewer'], {
      env: { ...env, OPENPASSWORD_AGENT: 'pinned-reviewer' },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let said = ''
    for await (const chunk of agent.stdout!) {
      said += chunk
      if (said.includes('\n')) break
    }
    const id = /Approve request (\S+) at (\S+?):? /.exec(said)
    assert.ok(id, 'the agent is told where to get access: ' + said)
    assert.equal(id[2], origin + '/activity')
    connect()
    await page.getByRole('status').filter({ hasText: 'Live' }).waitFor()
    const pinned = page.locator('section.pinned')
    await pinned.getByText('Pinned reviewer asks for access').waitFor({ timeout: 5000 })
    await page
      .getByRole('navigation', { name: 'Workspace navigation' })
      .getByLabel(/agent requests? waiting/)
      .waitFor()
    await captureBoth(page, 'activity-pinned-request', false)
    await pinned.getByRole('button', { name: 'Give Pinned reviewer access' }).click()
    assert.equal(
      await page.getByRole('dialog').getByLabel('Which agent request').inputValue(),
      id[1],
    )
    await captureBoth(page, 'activity-pinned-give-access', false)
    await page.getByRole('button', { name: 'Close dialog' }).click()
    const db = new DatabaseSync(join(home, 'vault.sqlite'))
    try {
      assert.equal(db.prepare('UPDATE pairs SET expires=0 WHERE id=?').run(id[1]!).changes, 1)
    } finally {
      db.close()
    }
    await pinned.getByText('Pinned reviewer asks for access').waitFor({ state: 'hidden', timeout: 5000 })
  } finally {
    connect()
    await page.unroute('**/api/admin/activity')
    agent?.kill()
    bridge.kill()
  }
}

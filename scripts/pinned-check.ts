import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Page } from 'playwright-core'
import { captureBoth } from './first-run-check.ts'

// `home` holds the identity of a host that is already enrolled at `origin` and the broker's data, and `page` is signed
// in as its owner. An agent on that computer asks for access while /activity is still connecting its feed: the request
// appears pinned at the top within five seconds without a reload, the Activity tab counts it, and Give access opens
// with that request chosen. A second agent asks while another page is open: the Activity badge there counts it within
// five seconds. A key the computer deposits is listed with them, with its fingerprint and a Review link. A request
// that expires, with no activity event, leaves the badge and the pinned list. With nothing waiting, a request still
// reaches the badge when the first refresh for it fails.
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
  const agents: ReturnType<typeof spawn>[] = []
  // An agent on the enrolled computer asks for access; returns what it was told.
  const ask = async (name: string, profile: string) => {
    const agent = spawn(process.execPath, ['public/openpassword-cli.cjs', 'pair', name], {
      env: { ...env, OPENPASSWORD_AGENT: profile },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    agents.push(agent)
    let said = ''
    for await (const chunk of agent.stdout!) {
      said += chunk
      if (said.includes('\n')) break
    }
    return said
  }
  const badge = page
    .getByRole('navigation', { name: 'Workspace navigation' })
    .getByLabel(/agent requests? waiting/)
  try {
    await once(bridge.stderr!, 'data')
    const said = await ask('Pinned reviewer', 'pinned-reviewer')
    const id = /Approve request (\S+) at (\S+?):? /.exec(said)
    assert.ok(id, 'the agent is told where to get access: ' + said)
    assert.equal(id[2], origin + '/activity')
    connect()
    await page.getByRole('status').filter({ hasText: 'Live' }).waitFor()
    const pinned = page.locator('section.pinned')
    await pinned.getByText('Pinned reviewer asks for access').waitFor({ timeout: 5000 })
    await badge.waitFor()
    await captureBoth(page, 'activity-pinned-request', false)
    await pinned.getByRole('button', { name: 'Give Pinned reviewer access' }).click()
    assert.equal(
      await page.getByRole('dialog').getByLabel('Which agent request').inputValue(),
      id[1],
    )
    await captureBoth(page, 'activity-pinned-give-access', false)
    await page.getByRole('button', { name: 'Close dialog' }).click()
    // Off the Activity page the badge still follows: a second request is counted without a reload.
    await page.goto(origin + '/workspace')
    await badge.filter({ hasText: '1' }).waitFor()
    const later = /Approve request (\S+) at /.exec(await ask('Pinned writer', 'pinned-writer'))
    assert.ok(later, 'the second agent is told where to get access')
    await badge.filter({ hasText: '2' }).waitFor({ timeout: 5000 })
    await captureBoth(page, 'workspace-badge-live', false)
    // A deposited key waits in the same list.
    await new Promise<void>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [
          'public/openpassword-cli.cjs',
          'key',
          'deposit',
          'openai',
          'Pinned models',
          'org-pinned',
          '--stdin',
        ],
        { env, timeout: 30000 },
        (error) => (error ? reject(Error('Test CLI failed: key deposit')) : resolve()),
      )
      child.stdin!.end('sk-synthetic-pinned-check-only\n')
    })
    await page.goto(origin + '/activity')
    const deposit = pinned.locator('article').filter({ hasText: 'Pinned models' })
    await deposit.getByText(/^Add a key for .+$/).waitFor()
    await deposit.getByRole('link', { name: 'Review' }).waitFor()
    await captureBoth(page, 'activity-pinned-deposit', false)
    // The tab's title carries the count of what waits, so it shows from another tab.
    assert.match(await page.title(), /^\([1-9]\d*\) OpenPassword/)
    await page.goto(origin + '/workspace')
    const expire = (request: string) => {
      const db = new DatabaseSync(join(home, 'vault.sqlite'))
      try {
        assert.equal(db.prepare('UPDATE pairs SET expires=0 WHERE id=?').run(request).changes, 1)
      } finally {
        db.close()
      }
    }
    expire(later[1]!)
    await badge.filter({ hasText: '1' }).waitFor({ timeout: 15000 })
    await page.goto(origin + '/activity')
    await pinned.getByText('Pinned reviewer asks for access').waitFor()
    expire(id[1]!)
    await pinned.getByText('Pinned reviewer asks for access').waitFor({ state: 'hidden', timeout: 5000 })
    const workspace = /\/api\/admin\/workspace\?/
    let reads = 0
    const count = (response: { url(): string }) => {
      if (workspace.test(response.url())) reads++
    }
    page.on('response', count)
    await page.goto(origin + '/workspace')
    // The page's own read, then the one made when its feed connects: only the request's refresh is left to fail.
    while (reads < 2) await page.waitForResponse(workspace)
    page.off('response', count)
    await badge.waitFor({ state: 'hidden' })
    let failed = false
    await page.route(workspace, (route) => {
      if (failed) return route.continue()
      failed = true
      return route.abort()
    })
    await ask('Pinned retry', 'pinned-retry')
    await badge.filter({ hasText: '1' }).waitFor({ timeout: 10000 })
    assert.ok(failed, 'the first refresh for the request failed')
    await page.unroute(workspace)
    // Notifications, with a stand-in for the browser's: the key in sessionStorage turns it on and names the permission.
    // It is text, because a function sent to the page would carry helpers the page does not have.
    await page.addInitScript({
      content: `{
        const mode = sessionStorage.getItem('pinned-notify')
        if (mode) {
          const said = (window.notified = [])
          Object.defineProperty(document, 'hidden', { get: () => true })
          window.Notification = function (title, options) { said.push(options.body) }
          window.Notification.permission = mode
          window.Notification.requestPermission = () => Promise.resolve(mode)
        }
      }`,
    })
    // It can be turned on before anything waits.
    await page.route(workspace, async (route) => {
      const response = await route.fetch()
      const empty = { requests: [], approvals: [], deposits: [], key_requests: [] }
      await route.fulfill({ response, json: { ...(await response.json()), ...empty } })
    })
    await page.evaluate("sessionStorage.setItem('pinned-notify', 'default')")
    await page.goto(origin + '/activity')
    await page.getByRole('button', { name: 'Notify me when something new waits' }).waitFor()
    assert.equal(await page.locator('section.pinned').count(), 0)
    await page.unroute(workspace)
    // What already waits when a hidden page loads is not news; what arrives afterwards is.
    await page.evaluate("sessionStorage.setItem('pinned-notify', 'granted')")
    await page.goto(origin + '/workspace')
    await page.waitForFunction("/^\\([1-9]/.test(document.title)")
    assert.equal(await page.evaluate('window.notified.length'), 0)
    await ask('Pinned notifier', 'pinned-notifier')
    await page.waitForFunction('window.notified.length === 1', undefined, { timeout: 10000 })
    await page.evaluate("sessionStorage.removeItem('pinned-notify')")
  } finally {
    connect()
    await page.unroute('**/api/admin/activity')
    for (const agent of agents) agent.kill()
    bridge.kill()
  }
}

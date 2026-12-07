import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import type { Page } from 'playwright-core'
import { captureBoth } from './first-run-check.ts'

// `home` holds the identity of a host that is already enrolled at `origin`, and `page` is signed in as its owner.
// An agent on that computer asks for access while /activity is open: the request appears pinned at the top within
// five seconds without a reload, the Activity tab counts it, and Give access opens with that request chosen. A
// second agent asks while another page is open: the Activity badge there counts it within five seconds. A key the
// computer deposits is listed there too, with its fingerprint and a Review link, so it is handled from /activity.
export async function checkPinnedRequests(page: Page, origin: string, home: string) {
  const env = {
    ...process.env,
    HOME: home,
    OPENPASSWORD_BROKER: origin,
    OPENPASSWORD_HOST_SOCKET: join(home, 'bridge.sock'),
  }
  // With a computer connected the workspace takes no pairing codes: /device says what to do instead of a dead end.
  await page.goto(origin + '/device')
  await page
    .getByRole('status')
    .filter({ hasText: 'This workspace takes no pairing codes' })
    .getByRole('link', { name: 'Workspace → Computers' })
    .waitFor()
  await captureBoth(page, 'device-needs-computer', false)
  await page.goto(origin + '/activity')
  await page.getByRole('status').filter({ hasText: 'Live' }).waitFor()
  const bridge = spawn(process.execPath, ['public/openpassword-cli.cjs', 'host', 'serve'], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  const agents: ReturnType<typeof spawn>[] = []
  // Everything each agent printed, by profile; read to the end so a later line never meets a closed pipe.
  const printed = new Map<string, string>()
  // An agent on the enrolled computer asks for access; returns its first line, what it was told.
  const ask = async (name: string, profile: string) => {
    const agent = spawn(process.execPath, ['public/openpassword-cli.cjs', 'pair', name], {
      env: { ...env, OPENPASSWORD_AGENT: profile },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    agents.push(agent)
    printed.set(profile, '')
    return new Promise<string>((resolve) => {
      agent.stdout!.on('data', (chunk) => {
        const all = printed.get(profile)! + chunk
        printed.set(profile, all)
        if (all.includes('\n')) resolve(all.split('\n')[0])
      })
    })
  }
  const badge = page
    .getByRole('navigation', { name: 'Workspace navigation' })
    .getByLabel(/agent requests? waiting/)
  try {
    await once(bridge.stderr!, 'data')
    const said = await ask('Pinned reviewer', 'pinned-reviewer')
    const id = /Give access to request (\S+) at (\S+)/.exec(said)
    assert.ok(id, 'the agent is told where to get access: ' + said)
    assert.equal(id[2], origin + '/activity')
    const pinned = page.locator('section.pinned')
    await pinned.getByText('Pinned reviewer asks for access').waitFor({ timeout: 5000 })
    await badge.waitFor()
    await captureBoth(page, 'activity-pinned-request', false)
    await pinned.getByRole('button', { name: 'Give Pinned reviewer access' }).click()
    assert.equal(
      await page.getByRole('dialog').getByLabel('Which agent request').inputValue(),
      id[1],
    )
    // One step: the name comes from the request and reading is already ticked, so Give access is the only click.
    const dialog = page.getByRole('dialog')
    assert.equal(await dialog.getByLabel('Agent name').inputValue(), 'Pinned reviewer')
    assert.ok(
      (await dialog.locator('fieldset input[type=checkbox]:checked').count()) > 0,
      'a request starts with the reading operations ticked',
    )
    for (const box of await dialog.locator('fieldset input[type=checkbox]:checked').all())
      assert.doesNotMatch(
        (await box.locator('xpath=..').innerText()) ?? '',
        /Asks you before each one/,
        'only operations that never ask are ticked for you',
      )
    await captureBoth(page, 'activity-pinned-give-access', false)
    const paired = agents.at(-1)!
    const finished = once(paired, 'exit')
    await dialog.getByRole('button', { name: 'Give access' }).click()
    await page
      .getByRole('status')
      .filter({ hasText: /^Pinned reviewer on .+ now has access to .+ for 24 hours\./ })
      .waitFor()
    assert.equal(await pinned.getByText('Pinned reviewer asks for access').count(), 0)
    // The agent's own `openpassword pair` ends by itself once the owner says yes.
    const [code] = (await Promise.race([
      finished,
      new Promise((_, no) => setTimeout(() => no(Error('pair did not finish')), 15000)),
    ])) as [number]
    assert.equal(code, 0)
    assert.match(printed.get('pinned-reviewer')!, /Device paired/)
    await captureBoth(page, 'activity-pairing-given', false)
    // Off the Activity page the badge still follows: a new request is counted without a reload.
    await page.goto(origin + '/workspace')
    await ask('Pinned writer', 'pinned-writer')
    await badge.filter({ hasText: '1' }).waitFor({ timeout: 5000 })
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
    await deposit.getByText(/^Add a .+ key$/).waitFor()
    await deposit.getByRole('link', { name: 'Review' }).waitFor()
    await captureBoth(page, 'activity-pinned-deposit', false)
    // The tab's title carries the count of what waits, so it shows from another tab.
    assert.match(await page.title(), /^\([1-9]\d*\) OpenPassword/)
  } finally {
    for (const agent of agents) agent.kill()
    bridge.kill()
  }
}

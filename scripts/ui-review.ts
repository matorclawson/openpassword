// The UI review pack: every screen and main dialog, 1440 px and 390 px, dark and light, from a throwaway installation
// with made-up accounts, agents and a connected service. Numbered so a reviewer can name a picture.
// No provider is contacted: the broker's outbound transport is replaced below.
// After `make build` (the console reaches the broker on port 4141): node --import tsx scripts/ui-review.ts OUTPUT_DIR
import { chromium, type Page } from 'playwright-core'
import { spawn, execFile } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'

const out = resolve(process.argv[2] ?? '')
assert.ok(process.argv[2], 'Usage: node --import tsx scripts/ui-review.ts OUTPUT_DIR')
mkdirSync(out, { recursive: true })

const stub: typeof fetch = async (input) => {
  const url = new URL(String(input))
  // The updates page reads the latest release; here it is the one running.
  if (url.pathname.endsWith('/releases/latest'))
    return Response.json({
      tag_name: 'v' + JSON.parse(readFileSync('package.json', 'utf8')).version,
      published_at: '2026-12-24T00:00:00Z',
    })
  if (url.hostname === 'api.github.com')
    return Response.json(
      url.pathname === '/user'
        ? { login: 'example-user', id: 1 }
        : [{ id: 2, name: 'example-service', full_name: 'example-org/example-service' }],
    )
  if (url.hostname === 'api.openai.com')
    return Response.json({
      id: 'chatcmpl-example',
      object: 'chat.completion',
      model: 'example-model',
      choices: [
        { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Done.' } },
      ],
      usage: { prompt_tokens: 420, completion_tokens: 180, total_tokens: 600 },
    })
  throw Error('The screenshot fixture does not contact ' + url.hostname)
}

const dir = mkdtempSync(join(tmpdir(), 'openpassword-screenshots-'))
const probe = createServer()
probe.listen(0, '127.0.0.1')
await once(probe, 'listening')
const port = (probe.address() as { port: number }).port
await new Promise<void>((ok) => probe.close(() => ok()))
const origin = 'http://localhost:' + port
const broker = service(dir, origin, stub)

async function post(page: Page, path: string, data: object) {
  const response = await page.request.post(origin + '/api' + path, { headers: { origin }, data })
  assert.equal(response.status(), 200, path + ' ' + (await response.text()))
  return response.json()
}
async function agent(token: string, path: string, body: object, key?: string) {
  const response = await fetch(origin + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'OpenPassword-Protocol-Version': '1',
      Authorization: 'Bearer ' + token,
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  assert.equal(response.status, 200, path + ' ' + text)
  return JSON.parse(text)
}

async function invite(page: Page) {
  await page.getByRole('button', { name: 'Connect OpenAgentInbox' }).click()
  await page.getByRole('button', { name: 'Make token' }).click()
  await page.getByText('Waiting for OpenAgentInbox').waitFor()
}
// What the application does with the pasted token: claim it with its return address and a fresh key.
async function claim(page: Page) {
  await invite(page)
  const token = await page.getByLabel('Invite token').inputValue()
  const { pid, t } = JSON.parse(Buffer.from(token.slice(4), 'base64url').toString())
  const key = generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }).x
  const answer = await page.request.post(origin + '/oidc/pair/claim', {
    data: { pid, t, app_name: 'OpenAgentInbox', redirect_uri: 'https://inbox.example.com/auth/callback', client_type: 'server', public_key: key },
  })
  assert.equal(answer.status(), 200, await answer.text())
  await page.getByText((await answer.json()).code, { exact: true }).waitFor()
  return { pid, t }
}

// The first write left waiting, for the picture of one approval opened by its link.
let waitingApproval = ''
// A write with long arguments, for the picture of how much of them an approval shows.
let longApproval = ''

async function populate(page: Page) {
  const connect = async (provider: string, label: string, identity: string) =>
    (
      await post(page, '/admin/connections', {
        provider,
        label,
        external_identity: identity,
        secret: 'synthetic-screenshot-value',
      })
    ).connection_id as string
  const github = await connect('github_read', 'Engineering GitHub', 'example-org')
  const openai = await connect('openai', 'Product OpenAI', 'models@example.com')
  const loops = await connect('loops', 'Newsletter', 'editorial@example.com')
  const grant = async (label: string, connection: string, operations: string[], extra = {}) =>
    (
      await post(page, '/admin/grants', {
        label,
        connection_id: connection,
        operations,
        hours: 168,
        ...extra,
      })
    ).access_token as string
  const reviewer = await grant('Release reviewer', github, ['github.user.get', 'github.repos.list'])
  const support = await grant('Support assistant', openai, ['openai.chat'], {
    model_lease: {
      model: 'example-model',
      calls: 200,
      max_tokens: 512,
      tariff: {
        input: 2000000,
        output: 8000000,
        budget_micro_usd: 5000000,
        as_of: '2026-11-01',
        source: 'https://example.com/pricing',
      },
    },
  })
  const writer = await grant('Newsletter writer', loops, ['loops.newsletter.create_campaign'])
  const invoke = (token: string, connection: string, operation: string, args: object, key: string) =>
    agent(token, '/v1/operations/' + operation + ':invoke', {
      connection_id: connection,
      operation_id: operation,
      arguments: args,
      idempotency_key: key,
    })
  for (let i = 0; i < 6; i++)
    await invoke(reviewer, github, i % 2 ? 'github.repos.list' : 'github.user.get', {}, 'read-' + i)
  for (let i = 0; i < 9; i++)
    await agent(
      support,
      '/v1/chat/completions',
      {
        model: 'example-model',
        messages: [{ role: 'user', content: 'Summarize the open questions.' }],
        max_tokens: 256,
      },
      'chat-' + i,
    )
  for (const name of ['November product notes', 'Maintenance window announcement']) {
    const held = await invoke(writer, loops, 'loops.newsletter.create_campaign', { name }, name)
    assert.equal(held.status, 'approval_required')
    waitingApproval ||= String(held.execution_id)
  }
  const long = 'Quarterly product notes for every subscriber: what changed, what is deprecated, what moves in the next release, and the dates of each maintenance window, with the links a reader needs to act on them'
  longApproval = String((await invoke(writer, loops, 'loops.newsletter.create_campaign', { name: long }, 'long-arguments')).execution_id)
  await post(page, '/admin/items', { title: 'Example mail login', username: 'studio@example.com', value: 'synthetic', category: 'login' })
  await post(page, '/admin/items', { title: 'Voice API key', username: '', value: 'synthetic', category: 'api_credentials' })
  await post(page, '/admin/items', { title: 'Build host key', username: '', value: 'synthetic', category: 'ssh_key' })
  const seats: string[] = []
  for (const n of ['rigging', 'cast', 'raster']) {
    await grant('studio-' + n, loops, ['loops.newsletter.create_campaign'])
    seats.push('studio-' + n)
  }
  // One more agent on the computer, which asks for the connected service below.
  await grant('studio-sound', loops, ['loops.newsletter.create_campaign'])
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  const tenant = String((db.prepare('SELECT tenant FROM grants LIMIT 1').get() as any).tenant)
  db.prepare('INSERT INTO cli_hosts(id,tenant,label,ticket,expires,pub,revoked) VALUES(?,?,?,?,?,?,0)').run('host_fixture', tenant, 'Studio Mac mini', null, 4102444800000, 'fixture')
  for (const label of [...seats, 'studio-sound'])
    db.prepare('INSERT INTO host_grants SELECT id,? FROM grants WHERE label=?').run('host_fixture', label)
  const names = ['generate_image','edit_image','vectorize_image','remove_background','replace_background','crisp_upscale','creative_upscale','create_style','list_styles','get_user','list_models','mix_images','outpaint','inpaint','erase_region','generate_mockup','upscale_video','explore_styles','image_to_prompt','list_jobs','get_job','list_projects','get_project','account_balance']
  const tools = names.map((n, i) => ({ name: n, description: 'Example description of what ' + n.replace(/_/g, ' ') + ' does, as the server words it, with its limits and the formats it accepts.', digest: String(i).padStart(64, '0'), read_only: /^(list|get|account)/.test(n), input_schema: { type: 'object' } }))
  db.prepare('INSERT INTO mcp_servers VALUES(?,?,?,?,?,?,?,?)').run('mcp_fixture', tenant, 'Recraft', 'https://mcp.recraft.ai/mcp', 'unused', JSON.stringify(tools), Date.now(), Date.now())
  db.prepare('INSERT INTO mcp_states VALUES(?,?,?,?,?)').run(createHash('sha256').update('ui-review').digest('hex'), 'no-session', tenant, Date.now() + 86400000, 'unused')
  // One agent already holds a custom grant, so the table has a row.
  db.prepare("INSERT INTO mcp_grants SELECT id,'mcp_fixture','generate_image',?,1,5 FROM grants WHERE label='studio-cast'").run('0'.repeat(64))
  db.prepare("INSERT INTO mcp_asks SELECT id,'mcp_fixture','waiting',? FROM grants WHERE label='studio-sound'").run(Date.now())
  db.close()
  // One agent works on a budget, has spent some of it, has a call that got no answer, and asks for more.
  const spender = new DatabaseSync(join(dir, 'vault.sqlite'))
  const id = String((spender.prepare("SELECT id FROM grants WHERE label='studio-raster'").get() as any).id)
  await post(page, '/admin/mcp/mcp_fixture/grants', { grant_id: id, tools: tools.map((t) => ({ name: t.name, digest: t.digest })), budget: { cap_microusd: 1000000 } })
  const budget = String((spender.prepare('SELECT id FROM mcp_budgets WHERE grant_id=?').get(id) as any).id)
  const spend = spender.prepare("INSERT INTO mcp_spend(entry_id,tenant,budget_id,call_id,grant_id,agent,service,tool,kind,amount_microusd,at) VALUES(?,?,?,?,?,'studio-raster','Recraft','vectorize_image',?,?,?)")
  for (const [call, state, kinds, amount] of [['mcpcall_done', 'confirmed', ['reserve', 'settle'], 585000], ['mcpcall_held', 'unknown', ['reserve'], 15000]] as const) {
    spender.prepare("INSERT INTO mcp_calls VALUES(?,?,?,'mcp_fixture','vectorize_image',?,'x','',?,?,NULL,?)").run(call, tenant, id, call, state, Date.now(), Date.now())
    for (const kind of kinds) spend.run(call + kind, tenant, budget, call, id, kind, amount, Date.now())
  }
  spender.prepare("INSERT INTO mcp_budget_asks VALUES(?,'mcp_fixture',5000000,'waiting',?,NULL)").run(id, Date.now())
  spender.close()
}

try {
  await broker.listen({ host: '127.0.0.1', port: Number(process.env.OPENPASSWORD_PORT || 4141) })
  const web = spawn(
    process.execPath,
    ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(port)],
    { stdio: 'ignore' },
  )
  try {
    let ready = false
    for (let i = 0; i < 100 && !ready; i++) {
      try {
        ready = (await fetch(origin + '/api/health')).ok
      } catch {}
      if (!ready) await delay(100)
    }
    assert.ok(ready, 'The console did not reach its broker')
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    })
    try {
      const page = await browser.newPage({
        viewport: { width: 1280, height: 800 },
        deviceScaleFactor: 1,
        colorScheme: 'light',
      })
      // The pane's leave-page warning is a native prompt, and one in the gate host's headless Chrome crashes it a few
      // screens later. The pictures move on from unsaved switches, so the warning is stopped here.
      await page.addInitScript("window.addEventListener('beforeunload', (e) => e.stopImmediatePropagation(), true)")
      await page.goto(origin)
      const code = await new Promise<string>((ok, no) =>
        execFile(
          process.execPath,
          ['public/openpassword-cli.cjs', 'setup-code'],
          {
            env: {
              ...process.env,
              HOME: dir,
              OPENPASSWORD_HOME: dir,
              OPENPASSWORD_BROKER: origin,
            },
          },
          (error, stdout) => (error ? no(Error('setup-code failed')) : ok(stdout.trim())),
        ),
      )
      await page.getByLabel('Setup code', { exact: true }).fill(code)
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      await page.getByLabel('Username').fill('operator')
      await page.getByLabel('Choose a password').fill('screenshot-fixture-only')
      await page.getByRole('button', { name: 'Create account' }).click()
      await page.getByRole('heading', { name: 'Activity', exact: true }).waitFor()
      await populate(page)

      // One signed-out page for every size: the gate host's headless Chrome dies when pages are opened and closed in turn.
      const out_ = await (await browser.newContext()).newPage()
      for (const [width, height, size] of [[1440, 900, 'desktop'], [390, 844, 'narrow']] as const)
        for (const scheme of ['light', 'dark'] as const) {
          await out_.setViewportSize({ width, height })
          await out_.emulateMedia({ colorScheme: scheme })
          await out_.goto(origin + '/login/reset')
          await out_.getByRole('button', { name: 'Continue' }).waitFor()
          await out_.screenshot({ path: join(out, '43-reset-' + size + '-' + scheme + '.png'), fullPage: true })
          await out_.getByRole('button', { name: 'Continue' }).click()
          await out_.getByRole('button', { name: 'Set password' }).waitFor()
          await out_.screenshot({ path: join(out, '44-reset-code-' + size + '-' + scheme + '.png'), fullPage: true })
        }

      // null keeps the number of a screen that is gone.
      const screens: ([string, string, ((p: Page) => Promise<void>)?] | null)[] = [
        ['home', '/overview'],
        ['vault', '/vault'],
        ['vault-item', '/vault', async (p) => { await p.locator('.vaultRow', { hasText: 'Example mail login' }).click() }],
        ['new-item', '/vault', async (p) => { await p.getByRole('button', { name: /New item/ }).first().click() }],
        ['private-new', '/vault/private-new'],
        ['agent-access', '/agents'],
        ['give-access', '/agents', async (p) => { await p.getByRole('button', { name: 'Give access' }).first().click() }],
        null,
        ['mcp-allow-sheet', '/vault/mcp_fixture', async (p) => { await p.getByRole('button', { name: 'Allow agent' }).click(); await p.locator('.agentPicks input').first().check() }],
        null,
        null,
        ['usage', '/activity/usage'],
        ['approvals', '/approvals'],
        ['activity', '/activity'],
        ['settings-workspace', '/settings'],
        ['settings-about', '/settings/about'],
        ['settings-updates', '/settings/updates'],
        ['settings-team', '/settings/team'],
        ['service-item', '/vault/mcp_fixture'],
        ['new-account', '/vault', async (p) => { await p.getByRole('button', { name: /New item/ }).first().click(); await p.getByRole('button', { name: /^Provider account/ }).click() }],
        ['account-item', '/vault', async (p) => { await p.getByRole('link', { name: /Engineering GitHub/ }).click() }],
        ['account-give-access', '/vault', async (p) => { await p.getByRole('link', { name: /Engineering GitHub/ }).click(); await p.getByRole('button', { name: 'Allow agent' }).click() }],
        ['new-account-save', '/vault', async (p) => { await p.getByRole('button', { name: /New item/ }).first().click(); await p.getByRole('button', { name: /^Provider account/ }).click(); await p.locator('dialog[open]').evaluate((d) => d.scrollTo(0, d.scrollHeight)) }],
        ['settings-security', '/settings/security'],
        ['change-username', '/settings/security', async (p) => { await p.getByRole('button', { name: 'Edit', exact: true }).click(); await p.getByRole('dialog').getByLabel('New username').waitFor() }],
        ['change-password', '/settings/security', async (p) => { await p.getByRole('button', { name: 'Change password', exact: true }).click(); await p.getByRole('dialog').getByLabel('Current password').waitFor() }],
        ['settings-applications', '/settings/applications'],
        ['register-app', '/settings/applications', async (p) => { await p.getByRole('button', { name: 'Custom OIDC (manual)', exact: true }).click(); await p.getByRole('dialog').getByText('Web app', { exact: true }).waitFor() }],
        ['settings-people', '/settings/people'],
        ['settings-computers', '/settings/computers'],
        ['approval-detail', '/approvals/' + waitingApproval],
        ['mcp-full-access', '/vault/mcp_fixture', async (p) => { await p.getByRole('button', { name: 'Allow agent' }).click(); await p.locator('.agentPicks input').first().check(); await p.getByRole('radio', { name: /Ask each time/ }).check() }],
        ['pairing-device', '/device'],
        ['http-api-new', '/vault/api_new'],
        ['http-api-item', '/vault/api_new', async (p) => { await p.getByLabel('Name', { exact: true }).fill('Example cloud'); await p.getByLabel('Address', { exact: true }).fill('https://api.example.com'); await p.getByLabel('Key', { exact: true }).fill('example-key'); await p.getByLabel('Without asking').fill('GET /v1/**'); await p.getByLabel('Ask me first').fill('POST /v1/servers'); await p.getByRole('button', { name: 'Connect' }).click(); await p.getByRole('heading', { name: 'Example cloud' }).waitFor() }],
        ['revoke-confirm', '/agents', async (p) => { await p.getByRole('button', { name: 'Revoke access for Release reviewer' }).click() }],
        ['deny-confirm', '/approvals', async (p) => { await p.getByRole('button', { name: 'Deny', exact: true }).first().click() }],
        ['approval-long-arguments', '/approvals/' + longApproval],
        // The second agent's save is refused here, and the first is answered without reaching the broker.
        ['allow-partial-save', '/vault/mcp_fixture', async (p) => {
          let asked = 0
          await p.unroute('**/api/admin/mcp/mcp_fixture/grants')
          await p.route('**/api/admin/mcp/mcp_fixture/grants', (route) =>
            route.fulfill(asked++ ? { status: 409, json: { detail: 'The tool list changed: look at it again' } } : { json: {} }),
          )
          await p.getByRole('button', { name: 'Allow agent' }).click()
          await p.locator('.agentPicks input').nth(0).check()
          await p.locator('.agentPicks input').nth(1).check()
          await p.getByRole('button', { name: 'Allow 2 agents' }).click()
          await p.locator('dialog[open] [role=alert]').waitFor()
        }],
        // Opened without the signed-in session, last so the number follows the screens above.
        ['sign-in', '/'],
        ['access-row-menu', '/vault/mcp_fixture', async (p) => { await p.locator('.rowMenu summary').first().click() }],
        ['budget-allow-sheet', '/vault/mcp_fixture', async (p) => { await p.getByRole('button', { name: 'Allow agent' }).click(); await p.locator('.agentPicks input').first().check(); await p.getByRole('radio', { name: /^Budget/ }).check() }],
        ['budget-top-up', '/vault/mcp_fixture', async (p) => { const row = p.locator('.accessRow', { hasText: 'studio-raster' }); await row.locator('.rowMenu summary').click(); await row.getByRole('button', { name: 'Top up' }).click() }],
        ['feed-token', '/settings/security', async (p) => {
          const make = p.getByRole('button', { name: /^(Create|Replace)$/ })
          await make.waitFor()
          // Only replacing asks first: a listener left waiting would answer the next run's question twice.
          if ((await make.textContent()) === 'Replace') p.once('dialog', (d) => void d.accept())
          await make.click()
          await p.locator('.copyable').waitFor()
        }],
        // The link of a service being added, answered here: no provider is asked.
        ['service-sign-in', '/vault', async (p) => {
          await p.route('**/api/admin/mcp', (route) =>
            route.request().method() === 'POST'
              ? route.fulfill({ json: { url: 'https://auth.example.com/authorize?response_type=code&client_id=example&state=' + 'x'.repeat(43) } })
              : route.continue(),
          )
          await p.getByRole('button', { name: /New item/ }).first().click()
          await p.getByRole('button', { name: /^Connected service/ }).click()
          await p.getByLabel('Name', { exact: true }).fill('Recraft')
          await p.getByLabel('MCP server address').fill('https://mcp.example.com/mcp')
          await p.getByRole('button', { name: 'Save item' }).click()
          await p.getByRole('button', { name: 'Open sign-in page' }).waitFor()
          await p.unroute('**/api/admin/mcp')
        }],
        // The same sign-in ending in a browser that is not unlocked.
        ['sign-in-handoff', '/api/oauth/mcp/callback?code=example&state=ui-review'],
        // Connecting an application, with this script standing in for the application.
        ['connect-app-token', '/settings/applications', async (p) => { await invite(p) }],
        ['connect-app-claimed', '/settings/applications', async (p) => { await claim(p) }],
        ['connect-app-approved', '/settings/applications', async (p) => {
          const { pid, t } = await claim(p)
          await p.getByRole('button', { name: 'Approve and connect' }).click()
          await p.getByText('Approved.', { exact: false }).waitFor()
          const got = await p.request.post(origin + '/oidc/pair/finalize', { data: { pid, t } })
          assert.equal(got.status(), 200, await got.text())
          assert.ok((await got.json()).client_secret_sealed, 'no sealed client secret')
        }],
        // Which agents may call an HTTP API, and a call of theirs that waits.
        ['http-api-agents', '/vault', async (p) => { await p.locator('.vaultRow', { hasText: 'Example cloud' }).first().click(); await p.getByRole('form', { name: 'Which agents may call' }).waitFor() }],
        ['http-api-approval', '/approvals', async (p) => {
          const call = { id: 'apicall_fixture', hash: '0'.repeat(64), api: 'Example cloud', origin: 'https://api.example.com', agent: 'studio-raster', method: 'POST', path: '/v1/servers', query: 'dry_run=false', headers: { 'content-type': 'application/json' }, body: '{"name":"render-02","type":"small"}', reason: 'Start a second render server for episode two', created: Date.now() }
          await p.route('**/api/admin/workspace?*', async (route) => {
            const answer = await route.fetch()
            await route.fulfill({ response: answer, json: { ...(await answer.json()), api_calls: [call] } })
          })
          await p.reload()
          await p.getByRole('group', { name: 'studio-raster asks to call Example cloud' }).scrollIntoViewIfNeeded()
        }],
      ]
      // A page without the signed-in session, kept open for the whole run.
      const stranger = await (await browser.newContext()).newPage()
      for (const [width, height, size] of [[1440, 900, 'desktop'], [390, 844, 'narrow']] as const)
        for (const scheme of ['light', 'dark'] as const) {
          await page.setViewportSize({ width, height })
          await page.emulateMedia({ colorScheme: scheme })
          let n = 0
          for (const screen of screens) {
            n++
            if (!screen) continue
            const [name, path, act] = screen
            const file = String(n).padStart(2, '0') + '-' + name + '-' + size + '-' + scheme + '.png'
            const signedOut = name === 'sign-in' || name === 'sign-in-handoff'
            const shown = signedOut ? stranger : page
            if (signedOut) {
              await stranger.setViewportSize({ width, height })
              await stranger.emulateMedia({ colorScheme: scheme })
            }
            await shown.goto(origin + path)
            await shown.locator(signedOut ? 'h1:visible, h2:visible' : 'main h1:visible, main h2:visible').first().waitFor()
            await delay(700)
            await act?.(shown)
            await shown.evaluate(() => document.fonts.ready)
            await delay(500)
            const over = await shown.locator('dialog[open]').count()
            await shown.screenshot({ path: join(out, file), fullPage: !over, animations: 'disabled' })
            // The waiting call was made up for its own picture only.
            if (name === 'http-api-approval') await shown.unroute('**/api/admin/workspace?*')
            console.log(file, await shown.evaluate(() => document.documentElement.scrollHeight))
          }
        }
      // Leaving the dialog revokes the invite, so the token the application holds stops working.
      await page.setViewportSize({ width: 1440, height: 900 })
      for (const leave of ['Escape', 'Cancel']) {
        await page.goto(origin + '/settings/applications')
        const { pid, t } = await claim(page)
        if (leave === 'Escape') await page.keyboard.press('Escape')
        else await page.getByRole('button', { name: 'Cancel' }).click()
        await page.getByRole('dialog').waitFor({ state: 'detached' })
        const after = await page.request.post(origin + '/oidc/pair/finalize', { data: { pid, t } })
        assert.equal(after.status(), 401, leave + ' left the invite usable: ' + (await after.text()))
      }
      // After a save that only partly worked, a retry sends the agents still in the sheet and no one else.
      await page.setViewportSize({ width: 1440, height: 900 })
      const sent: string[] = []
      await page.unroute('**/api/admin/mcp/mcp_fixture/grants')
      await page.route('**/api/admin/mcp/mcp_fixture/grants', (route) => {
        sent.push(route.request().postDataJSON().grant_id)
        return sent.length === 2 ? route.fulfill({ status: 409, json: { detail: 'Refused once' } }) : route.continue()
      })
      await page.goto(origin + '/vault/mcp_fixture')
      await page.getByRole('button', { name: 'Allow agent' }).click()
      await page.locator('.agentPicks input').nth(0).check()
      await page.locator('.agentPicks input').nth(1).check()
      await page.getByRole('button', { name: 'Allow 2 agents' }).click()
      await page.locator('dialog[open] [role=alert]').waitFor()
      await page.getByRole('radio', { name: /Ask each time/ }).check()
      await page.getByRole('button', { name: /^Allow \d+ agents?$/ }).click()
      await page.locator('dialog[open]').waitFor({ state: 'detached' })
      assert.deepEqual(sent.slice(2), [sent[1]], 'a retry rewrote an agent that was already saved')
      console.log('A retry after a partial save sent only the agent that was left.')

      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
      await page.locator('.savedNote').getByRole('button', { name: 'Copy' }).click()
      await page.locator('.savedNote').getByRole('button', { name: 'Copied' }).waitFor()
      const handed = await page.evaluate(() => navigator.clipboard.readText())
      // The line names no server address.
      assert.match(handed, /^OpenPassword access: .+ on .+ can use .+: Ask each time\. OpenPassword vault item ".+" \(id: mcp_fixture, workspace: .+\)\.$/)
      console.log('Copied: ' + handed)
      // A waiting tool call is in the queue and on the badge, and deciding it leaves a line that says what happens next.
      let waiting = [{ id: 'mcpcall_fixture', server_id: 'mcp_fixture', server: 'Recraft', tool: 'generate_image', hash: '0'.repeat(64), arguments: { prompt: 'a cat', styles: ['ink wash', 'flat colour'], size: { width: 1920, height: 1080 } }, reason: 'Draw the cat for the opening frame of episode two', agent: 'studio-raster', created: Date.now() }]
      await page.route('**/api/admin/workspace?*', async (route) => {
        const answer = await route.fetch()
        await route.fulfill({ response: answer, json: { ...(await answer.json()), mcp_calls: waiting } })
      })
      await page.route('**/api/admin/mcp/calls/mcpcall_fixture/approve', (route) => {
        waiting = []
        return route.fulfill({ json: { ok: true } })
      })
      await page.goto(origin + '/approvals')
      const card = page.getByRole('group', { name: 'studio-raster asks to call generate_image on Recraft' })
      await card.waitFor()
      // The front page is Activity, with the same card to decide on.
      await page.goto(origin)
      await page.waitForURL(origin + '/activity')
      await card.waitFor()
      await page.screenshot({ path: join(out, '42-front-page.png'), fullPage: true })
      await page.goto(origin + '/approvals')
      await card.waitFor()
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme })
        await page.screenshot({ path: join(out, '40-mcp-call-waiting-' + scheme + '.png'), fullPage: true })
      }
      await card.getByRole('button', { name: 'Approve' }).click()
      await card.waitFor({ state: 'detached' })
      await page.getByRole('status').filter({ hasText: 'Approved: generate_image for studio-raster on Recraft' }).waitFor()
      await page.screenshot({ path: join(out, '41-mcp-call-approved.png'), fullPage: true })
      console.log('A waiting tool call was in the queue, and Approve said what happens next.')
    } finally {
      await browser.close()
    }
  } finally {
    web.kill('SIGTERM')
  }
} finally {
  await broker.close()
  rmSync(dir, { recursive: true, force: true })
}

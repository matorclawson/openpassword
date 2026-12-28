// Stress fixture: a scratch installation with 1,000+ vault items, 40 agents and 250 approval requests, then
// screenshots of it and the list column measured while moving between item types. Nothing here reaches a provider or
// an existing vault: the data directory is temporary and the broker's outbound transport is replaced.
// After `make build`:
//   node --import tsx scripts/seed-stress-fixtures.ts OUTPUT_DIR   measure and photograph it
//   node --import tsx scripts/seed-stress-fixtures.ts --demo-user  keep it running, to look around in
// The demo is this same scratch installation on localhost. Its user and password are made for this run and printed once;
// Ctrl+C deletes everything, and the next run starts again from the same data. The server has no demo sign-in.
import { chromium, type Page } from 'playwright-core'
import { spawn, execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'

const demo = process.argv.includes('--demo-user')
const out = resolve(process.argv[2] ?? '')
assert.ok(process.argv[2], 'Usage: node --import tsx scripts/seed-stress-fixtures.ts OUTPUT_DIR | --demo-user')
if (!demo) mkdirSync(out, { recursive: true })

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


// Lengths and scripts cycle by index, so every run makes the same vault.
const words = ['API', 'Evaluación anual de proveedores', 'Münster Straßenbau Verwaltung', '日本語のサービス鍵', 'benchmark-key',
  'prod_read_replica_eu_central_1_reporting_credential_do_not_rotate_without_ticket', 'DNS', 'Newsletter delivery']
const title = (i: number) => {
  const base = words[i % words.length] + ' ' + String(i).padStart(4, '0')
  return i % 25 === 0 ? (base + ' · billing and reconciliation for the international editorial desk and its partners').slice(0, 110) : base
}
const user = (i: number) =>
  i % 5 === 0 ? '' : i % 7 === 0 ? 'very.long.service.account.name.for.automation+' + i + '@subsidiary.example-organisation.com' : 'user' + i + '@example.com'

const named = { items: [] as { id: string; title: string }[], accounts: [] as string[], services: [] as { id: string; label: string; tools: number; agents: number }[] }
const counts = { credentials: 0, providerAccounts: 0, mcpServices: 0, agents: 0, approvalRequests: 0, mcpToolGrants: 0, serviceRequests: 0 }

async function populate(page: Page) {
  const providers = ['github_read', 'openai', 'loops']
  const connections: string[] = []
  for (let i = 0; i < 60; i++) {
    const label = (i % 6 === 0 ? 'International editorial newsletter delivery account for partner publications ' : 'Account ') + String(i).padStart(2, '0')
    const made = await post(page, '/admin/connections', { provider: providers[i % 3], label, external_identity: user(i + 1) || 'example-org', secret: 'synthetic-stress-value' })
    connections.push(made.connection_id)
    named.accounts.push(label)
    counts.providerAccounts++
  }
  const categories = ['login', 'api_credentials', 'ssh_key']
  for (let i = 0; i < 940; i++) {
    const made = await post(page, '/admin/items', { title: title(i), username: user(i), value: 'synthetic', category: categories[i % 3] })
    named.items.push({ id: made.id, title: title(i) })
    counts.credentials++
  }
  const loops = connections[2]
  const tokens: { token: string; label: string }[] = []
  for (let i = 0; i < 40; i++) {
    const label = i % 4 === 0 ? 'international-editorial-desk-photography-assistant-' + i : i % 3 === 0 ? 'studio-cast-' + i : 'agent-' + i
    const made = await post(page, '/admin/grants', { label, connection_id: loops, operations: ['loops.newsletter.create_campaign'], hours: 168 })
    tokens.push({ token: made.access_token, label })
    counts.agents++
  }
  const waiting: string[] = []
  for (let i = 0; i < 250; i++) {
    const operation = 'loops.newsletter.create_campaign'
    const held = await agent(tokens[i % 40].token, '/v1/operations/' + operation + ':invoke', {
      connection_id: loops, operation_id: operation, arguments: { name: title(i) }, idempotency_key: 'stress-' + i,
    })
    assert.equal(held.status, 'approval_required')
    waiting.push(String(held.execution_id))
    counts.approvalRequests++
  }
  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  const tenant = String((db.prepare('SELECT tenant FROM grants LIMIT 1').get() as any).tenant)
  db.prepare('INSERT INTO cli_hosts(id,tenant,label,ticket,expires,pub,revoked) VALUES(?,?,?,?,?,?,0)').run('host_fixture', tenant, 'Studio Mac mini in the second-floor production room', null, 4102444800000, 'fixture')
  for (const { label } of tokens) db.prepare('INSERT INTO host_grants SELECT id,? FROM grants WHERE label=?').run('host_fixture', label)
  const ids = tokens.map((t) => String((db.prepare('SELECT id FROM grants WHERE label=?').get(t.label) as any).id))
  const toolsOf = (n: number) => Array.from({ length: n }, (_, i) => ({
    name: ['generate_image', 'edit_image', 'list_models', 'get_user', 'remove_background'][i % 5] + (i < 5 ? '' : '_' + i),
    description: 'Vendor description that runs on: what this tool does, its limits, the formats it accepts, and when a model should prefer another one. '.repeat(1 + (i % 4)),
    digest: String(i).padStart(64, '0'), read_only: i % 5 === 2 || i % 5 === 3, input_schema: { type: 'object' },
  }))
  const sizes = [25, 0, 5, 80]
  for (let i = 0; i < 12; i++) {
    const tools = toolsOf(sizes[i % 4])
    const id = 'mcp_stress' + String(i).padStart(2, '0')
    const label = (i === 0 ? 'Recraft' : i % 3 === 0 ? 'Enterprise document intelligence and translation service ' + i : 'Service ' + i)
    db.prepare('INSERT INTO mcp_servers VALUES(?,?,?,?,?,?,?,?)').run(id, tenant, label, 'https://mcp' + i + '.example.com/very/long/path/to/the/streamable/http/endpoint/mcp', 'unused', JSON.stringify(tools), Date.now(), Date.now())
    named.services.push({ id, label, tools: tools.length, agents: tools.length ? [0, 1, 15][i % 3] : 0 })
    counts.mcpServices++
  }
  db.close()
  for (const s of named.services)
    for (let a = 0; a < s.agents; a++) {
      await post(page, '/admin/mcp/' + s.id + '/grants', { grant_id: ids[a], tools: toolsOf(s.tools).slice(0, 8).map((t) => ({ name: t.name, digest: t.digest })) })
      counts.mcpToolGrants++
    }
  // Three agents asking to use the first service, which nobody has yet.
  const asking = new DatabaseSync(join(dir, 'vault.sqlite'))
  for (const [n, id] of ids.slice(30, 33).entries()) {
    asking.prepare("INSERT INTO mcp_asks VALUES(?,?,'waiting',?)").run(id, named.services[0].id, Date.now() - n)
    counts.serviceRequests++
  }
  asking.close()
  return waiting
}

const shift: Record<string, unknown>[] = []
try {
  await broker.listen({ host: '127.0.0.1', port: Number(process.env.OPENPASSWORD_PORT || 4141) })
  const web = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(port)], { stdio: 'ignore' })
  try {
    for (let i = 0; i < 300; i++) {
      try { if ((await fetch(origin + '/api/health')).ok) break } catch {}
      await delay(100)
    }
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
      // Ctrl+C has to reach the cleanup below, which deletes the data.
      handleSIGINT: !demo,
      handleSIGTERM: !demo,
    })
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
      await page.addInitScript("window.addEventListener('beforeunload', (e) => e.stopImmediatePropagation(), true)")
      await page.goto(origin)
      const code = await new Promise<string>((ok, no) =>
        execFile(process.execPath, ['public/openpassword-cli.cjs', 'setup-code'],
          { env: { ...process.env, HOME: dir, OPENPASSWORD_HOME: dir, OPENPASSWORD_BROKER: origin } },
          (error, stdout) => (error ? no(Error('setup-code failed')) : ok(stdout.trim()))))
      await page.getByLabel('Setup code', { exact: true }).fill(code)
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      const username = demo ? 'demo' : 'operator'
      const password = randomBytes(12).toString('base64url')
      await page.getByLabel('Username').fill(username)
      await page.getByLabel('Choose a password').fill(password)
      await page.getByRole('button', { name: 'Create account' }).click()
      await page.getByRole('heading', { name: 'Activity', exact: true }).waitFor()
      const started = Date.now()
      const waiting = await populate(page)
      const seeded = Date.now() - started
      if (demo) {
        console.log(JSON.stringify(counts), 'seeded in', seeded, 'ms')
        console.log('Demo workspace: ' + origin + '\n  username: ' + username + '\n  password: ' + password + '\nCtrl+C ends it and deletes its data.')
        await new Promise<void>((stop) => {
          process.once('SIGINT', () => stop())
          process.once('SIGTERM', () => stop())
        })
      } else {

      const svc = (tools: number) => named.services.find((s) => s.tools === tools)!
      const screens: [string, string][] = [
        ['home', '/overview'], ['vault', '/vault'], ['item-short', '/vault/' + named.items[6].id], ['item-long', '/vault/' + named.items[25].id],
        ['service-25', '/vault/' + svc(25).id], ['service-0', '/vault/' + svc(0).id], ['service-5', '/vault/' + svc(5).id],
        ['service-80', '/vault/' + svc(80).id], ['approvals', '/approvals'], ['approval', '/approvals/' + waiting[0]],
        ['agents', '/agents'], ['activity', '/activity'], ['usage', '/activity/usage'], ['settings', '/settings'],
        ['settings-people', '/settings/people'], ['settings-computers', '/settings/computers'], ['settings-security', '/settings/security'],
        ['settings-applications', '/settings/applications'], ['settings-team', '/settings/team'], ['settings-about', '/settings/about'], ['settings-updates', '/settings/updates'],
        ['private-vault', '/vault/private'],
      ]
      const timing: Record<string, number> = {}
      for (const [width, height] of [[1440, 900], [1024, 768]] as const)
        for (const scheme of ['light', 'dark'] as const) {
          await page.setViewportSize({ width, height })
          await page.emulateMedia({ colorScheme: scheme })
          const shot = (name: string) => page.screenshot({ path: join(out, name + '-' + width + '-' + scheme + '.png') })
          for (const [name, path] of screens) {
            const at = Date.now()
            await page.goto(origin + path)
            await page.locator('main h1:visible, main h2:visible').first().waitFor({ timeout: 60000 })
            timing[name] ??= Date.now() - at
            await delay(700)
            await shot(name)
          }
          // Sibling switching by clicking rows: a service, a provider account, a credential, and back.
          await page.goto(origin + '/vault')
          await page.locator('.vaultRow').first().waitFor({ timeout: 60000 })
          const rows = [named.services[0].label, named.accounts[1], 'API 0', named.services[1].label, named.accounts[0]]
          let n = 0
          for (const text of rows) {
            const row = page.locator('.vaultRow', { hasText: text }).first()
            if (!(await row.count()) || !(await row.isVisible())) {
              shift.push({ width, scheme, row: text, missing: true })
              continue
            }
            await row.click()
            await delay(800)
            const box = async (selector: string) => (await page.locator(selector).first().boundingBox()) ?? null
            shift.push({ width, scheme, row: text, rail: await box('.shell aside'), list: await box('.vaultList'), pane: await box('.vaultPane') })
            await shot('switch-' + ++n)
          }
        }
      writeFileSync(join(out, 'receipt.json'), JSON.stringify({ counts, vaultItems: counts.credentials + counts.providerAccounts + counts.mcpServices, seededMs: seeded, firstLoadMs: timing, switching: shift }, null, 2))
      console.log(JSON.stringify(counts), 'seeded in', seeded, 'ms')
      }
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

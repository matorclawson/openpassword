import assert from 'node:assert/strict'
import type { Page } from 'playwright-core'

// While the service restarts, the proxy in front answers with its own error page. Settings must say so in plain words,
// keep looking, and recover by itself.
export async function checkRestart(p: Page, origin: string) {
  const reads = /\/api\/admin\/updates(\?|$)/
  let refused = 0
  await p.route(reads, (route) => {
    refused++
    return route.fulfill({ status: 502, contentType: 'text/html', body: '<html><h1>502 Bad Gateway</h1></html>' })
  })
  await p.goto(origin + '/settings/updates')
  await p.getByRole('status').filter({ hasText: 'OpenPassword is not answering' }).waitFor({ timeout: 40000 })
  assert.ok(refused > 1, 'A read is tried again')
  assert.doesNotMatch(await p.locator('main').innerText(), /JSON|unexpected character|Unexpected token/i)
  await p.unroute(reads)
  await p.getByRole('heading', { name: 'Updates' }).waitFor({ timeout: 40000 })
  await p.goto(origin + '/overview')
  await p.getByRole('heading', { name: 'Overview', exact: true }).waitFor()
  console.log('Settings named a restart in plain words and recovered without a reload.')
}

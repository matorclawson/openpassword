import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import config from '../next.config.ts'

test('every address used before redirects to a page that exists', async () => {
  const redirects = await config.redirects!()
  for (const old of ['grants', 'agent-access', 'consumption', 'workspace', 'team', 'updates', 'private-vault']) {
    const to = redirects.find((r) => r.source === '/' + old)?.destination
    assert.ok(to && existsSync('app/(console)' + to + '/page.tsx'), old + ' → ' + to)
    assert.equal(['app/', 'app/(console)/'].some((d) => existsSync(d + old + '/page.tsx')), false, old + ' still has its own page')
  }
  // Each path the navigation names has a page.
  const block = /const paths: Record<Tab, string> = \{([^}]+)\}/.exec(readFileSync('app/console/nav.ts', 'utf8'))![1]
  for (const [, path] of block.matchAll(/'(\/[a-z/-]*)'/g)) assert.ok(existsSync('app/(console)' + path + '/page.tsx'), path)
})

test('console links to an agent access entry use its current address', () => {
  for (const f of [
    'app/console/shell.tsx',
    'app/console/dialog.tsx',
    'app/screens/vault.tsx',
    'app/(console)/connections/page.tsx',
    'app/ui/section.tsx',
    'app/console/grants.tsx',
    'app/console/nav.ts',
    'app/screens/agent-access.tsx',
    'app/screens/connections.tsx',
    'app/bundle-page.tsx',
    'app/activity-names.ts',
  ])
    assert.doesNotMatch(readFileSync(f, 'utf8'), /['"`]\/(grants|agent-access)\b/, f)
})

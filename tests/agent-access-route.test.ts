import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import config from '../next.config.ts'

const read = (p: string) => readFileSync(new URL('../' + p, import.meta.url), 'utf8')

// The Agent access page lives at /agent-access (GLOSSARY.md); /grants is kept only as a redirect for old links.
test('/grants redirects to /agent-access, which serves the console', async () => {
  const redirects = (await config.redirects?.()) ?? []
  const old = redirects.filter((r) => r.source === '/grants')
  assert.equal(old.length, 1)
  assert.equal(old[0].destination, '/agent-access')
  assert.ok(existsSync(new URL('../app/agent-access/page.tsx', import.meta.url)))
  assert.ok(
    !existsSync(new URL('../app/grants/page.tsx', import.meta.url)),
    'no page left at /grants',
  )
  assert.match(read('app/page.tsx'), /'Agent access': '\/agent-access',/)
})

test('console links to an agent access entry use /agent-access', () => {
  for (const f of ['app/page.tsx', 'app/bundle-page.tsx'])
    assert.doesNotMatch(read(f), /['"`]\/grants\b/, f)
})

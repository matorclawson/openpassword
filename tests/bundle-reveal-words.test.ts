import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MayDo } from '../app/bundle-page.tsx'
import { providers } from '../packages/connectors/index.ts'
import { ApprovalPreview } from '../app/approval-preview.tsx'

const line = (extra: object = {}) =>
  ({ label: 'app key', provider: 'stored_secret', operations: ['stored_secret.reveal'], hours: 24, ...extra }) as never
const page = (l: object) =>
  renderToStaticMarkup(createElement(MayDo, { line: line(l), provider: providers.stored_secret }))

test('the bundle page says a reveal asks each time, and says so truthfully when an allowance is set', () => {
  const plain = page({})
  assert.match(plain, /Asks you before each one/)
  assert.doesNotMatch(plain, /without asking you/)
  // Were a daily allowance ever present on a reveal line, the page must not say it asks each time.
  const allowed = page({ draft_limit: 3 })
  assert.match(allowed, /Up to 3 times a day, the key itself, without asking you/)
  assert.doesNotMatch(allowed, /Asks you before each one/)
})

test('the approval page for a reveal names the key and the computer and says it cannot be taken back', () => {
  const html = renderToStaticMarkup(
    createElement(ApprovalPreview, {
      operation: 'stored_secret.reveal',
      value: { schema: 'stored-secret-reveal/1', connection: 'Supabase key', host: 'App server' },
    }),
  )
  assert.match(html, /Supabase key/)
  assert.match(html, /App server/)
  assert.match(html, /cannot take it back/)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRequest } from '../packages/connectors/index.ts'

test('github.checks.list and github.status.get read the commit named, by GET, with the paging given', () => {
  const checks = buildRequest('github_read', 'github.checks.list', { owner: 'o', repo: 'r', ref: 'main', per_page: 50 }, 'tok')
  assert.equal(checks.url.pathname, '/repos/o/r/commits/main/check-runs')
  assert.equal(checks.url.searchParams.get('per_page'), '50')
  assert.equal(checks.init.method, 'GET')
  const status = buildRequest('github_read', 'github.status.get', { owner: 'o', repo: 'r', ref: 'abc123' }, 'tok')
  assert.equal(status.url.pathname, '/repos/o/r/commits/abc123/status')
  assert.equal(status.init.method, 'GET')
})

test('a ref that could change the path is refused or kept inside it', () => {
  for (const ref of ['../../user', 'a/../../x', 'a?b=c', 'a#b']) {
    let url: URL | undefined
    try {
      url = buildRequest('github_read', 'github.checks.list', { owner: 'o', repo: 'r', ref }, 'tok').url
    } catch {
      continue
    }
    assert.match(url.pathname, /^\/repos\/o\/r\/commits\/[^/]+\/check-runs$/, ref)
    assert.equal(url.search, '', ref)
  }
})

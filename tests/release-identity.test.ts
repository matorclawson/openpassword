import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import releasePackage from '../package.json' with { type: 'json' }
import { releaseHeader, releaseIdentity } from '../server/release-identity.ts'
import { service } from '../server/service.ts'

const commit = '0123456789abcdef0123456789abcdef01234567'

function folder(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'op-release-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('release identity is the version in a checkout, with the commit from a matching RELEASE.json', (t) => {
  const dir = folder(t)
  const version = releasePackage.version
  const write = (body: string) => writeFileSync(join(dir, 'RELEASE.json'), body)
  assert.equal(releaseIdentity(dir), version)
  write(JSON.stringify({ version, commit }))
  assert.equal(releaseIdentity(dir), version + '+0123456789ab')
  for (const body of [
    JSON.stringify({ version: '0.0.0', commit }),
    JSON.stringify({ version, commit: 'abc' }),
    JSON.stringify({ version, commit: commit + '\r\nx: y' }),
    JSON.stringify({ version }),
    'null',
    'not json',
  ]) {
    write(body)
    assert.equal(releaseIdentity(dir), undefined, body)
  }
  // A version of another shape is never put in a header.
  assert.equal(releaseIdentity(folder(t), '1.2.3\r\nx: y'), undefined)
})

test('answers and refusals both carry the release header', async (t) => {
  const api = service(folder(t))
  t.after(() => api.close())
  for (const url of ['/health', '/v1/connections', '/no-such-path']) {
    const answer = await api.inject(url)
    assert.equal(answer.headers[releaseHeader], releaseIdentity(), url)
  }
})

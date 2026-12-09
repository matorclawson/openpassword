import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { service } from '../server/service.ts'
import { buildHeader, readBuild } from '../server/build-info.ts'

const commit = 'a'.repeat(40)
const tree = 'b'.repeat(40)

function release(root: string, extra: object = {}) {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '0.0.1' }))
  writeFileSync(
    join(root, 'RELEASE.json'),
    JSON.stringify({
      name: 'openpassword',
      version: '9.9.9',
      commit,
      tree,
      platform: 'linux',
      arch: 'arm64',
      node: 'v24.0.0',
      node_binary_sha256: 'c'.repeat(64),
      lockfile_sha256: 'd'.repeat(64),
      source_epoch: 1760000000,
      per_build_files: ['server/secret-path.txt'],
      ...extra,
    }),
  )
}

test('a packaged tree reports its version, commit, tree and epoch and nothing else of RELEASE.json', () => {
  const root = mkdtempSync(join(tmpdir(), 'op-build-'))
  try {
    release(root)
    const b = readBuild(root)
    assert.deepEqual(b, { version: '9.9.9', commit, tree, source_epoch: 1760000000 })
    assert.equal(buildHeader(b), '9.9.9+aaaaaaaa')
    assert.doesNotMatch(JSON.stringify(b), /secret-path|node_binary|lockfile|arm64/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a checkout without RELEASE.json says it is unpackaged, a malformed one reports unknown', () => {
  const root = mkdtempSync(join(tmpdir(), 'op-build-'))
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '0.0.1' }))
    assert.deepEqual(readBuild(root), { version: '0.0.1', commit: 'unpackaged', tree: null, source_epoch: null })
    release(root, { commit: '../../etc/passwd', tree: 5, source_epoch: 'x' })
    assert.deepEqual(readBuild(root), { version: '9.9.9', commit: 'unknown', tree: null, source_epoch: null })
    release(root, { name: 'other' })
    assert.equal(readBuild(root).commit, 'unpackaged')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('/health and every reply carry the build, and the op names stay behind the owner session', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-test-'))
  const root = mkdtempSync(join(tmpdir(), 'op-build-'))
  release(root)
  const app = service(dir, undefined, undefined, undefined, undefined, { buildRoot: root })
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  })
  const health = await app.inject('/health')
  assert.equal(health.statusCode, 200)
  assert.deepEqual(health.json().build, { version: '9.9.9', commit, tree, source_epoch: 1760000000 })
  assert.equal(health.headers['x-openpassword-build'], '9.9.9+aaaaaaaa')
  assert.equal(health.json().contract, undefined)
  assert.doesNotMatch(health.body, /secret-path|lockfile|node_binary/)
  // An error reply and a refused request carry the header too.
  const missing = await app.inject('/no-such-route')
  assert.equal(missing.statusCode, 404)
  assert.equal(missing.headers['x-openpassword-build'], '9.9.9+aaaaaaaa')
  // Without a session the op names are refused.
  const refused = await app.inject({ method: 'GET', url: '/admin/build', headers: { 'openpassword-protocol-version': '1' } })
  assert.equal(refused.statusCode, 401)
  assert.doesNotMatch(refused.body, /\.post|\.list|ops/)
  // With the owner's session they are the connector registry's.
  const login = await app.inject({
    method: 'POST',
    url: '/admin/login',
    payload: { token: readFileSync(join(dir, 'operator.token'), 'utf8') },
    headers: { 'openpassword-protocol-version': '1' },
  })
  assert.equal(login.statusCode, 200, login.body)
  const cookie = String(login.headers['set-cookie']).split(';')[0]
  const owner = await app.inject({ method: 'GET', url: '/admin/build', headers: { cookie, 'openpassword-protocol-version': '1' } })
  assert.equal(owner.statusCode, 200, owner.body)
  const { build, contract } = owner.json()
  assert.equal(build.commit, commit)
  const { providers } = await import('../packages/connectors/index.ts')
  assert.deepEqual(
    contract.ops,
    Object.values(providers).flatMap((p) => p.actions.map((a) => a.id)).sort(),
  )
  assert.ok(contract.ops.length > 0)
})

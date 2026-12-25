import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { service } from '../server/service.ts'
import { readBuild } from '../server/build-info.ts'
import { buildProblem, reportsBuild } from '../deploy/upgrade.ts'

const commit = 'a'.repeat(40)
const tree = 'b'.repeat(40)

function release(root: string, extra: object = {}, version = '9.9.9') {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version }))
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
const packaged = { state: 'packaged', version: '9.9.9', commit, tree, source_epoch: 1760000000 }

test('a packaged tree reports version, commit, tree and epoch and nothing else of RELEASE.json', () => {
  const root = mkdtempSync(join(tmpdir(), 'op-build-'))
  try {
    release(root)
    const b = readBuild(root)
    assert.deepEqual(b, packaged)
    assert.doesNotMatch(JSON.stringify(b), /secret-path|node_binary|lockfile|arm64/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('no record is a checkout; an unreadable, malformed, mismatched or foreign record is invalid, never healthy', () => {
  const root = mkdtempSync(join(tmpdir(), 'op-build-'))
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '0.0.1' }))
    assert.deepEqual(readBuild(root), { state: 'checkout', version: '0.0.1' })
    release(root, { version: '9.9.8' }) // the record names another version than the package
    assert.deepEqual(readBuild(root), { state: 'invalid', version: '9.9.9' })
    release(root, { commit: '../../etc/passwd' })
    assert.equal(readBuild(root).state, 'invalid')
    release(root, { commit: 'A'.repeat(40) })
    assert.equal(readBuild(root).state, 'invalid')
    release(root, { name: 'other' })
    assert.equal(readBuild(root).state, 'invalid')
    writeFileSync(join(root, 'RELEASE.json'), '{ not json')
    assert.equal(readBuild(root).state, 'invalid')
    writeFileSync(join(root, 'RELEASE.json'), 'null')
    assert.equal(readBuild(root).state, 'invalid')
    rmSync(join(root, 'RELEASE.json'))
    mkdirSync(join(root, 'RELEASE.json')) // present but not readable as a file
    assert.equal(readBuild(root).state, 'invalid')
    rmSync(join(root, 'RELEASE.json'), { recursive: true })
    // The last second a date can hold is kept; the one after it would fail every conversion, so it is dropped.
    for (const [source_epoch, kept] of [[8640000000000, 8640000000000], [8640000000001, null]]) {
      release(root, { source_epoch })
      assert.equal((readBuild(root) as { source_epoch: number | null }).source_epoch, kept)
    }
    release(root, { tree: 5, source_epoch: 'x' }) // optional fields of the wrong shape are dropped, not trusted
    assert.deepEqual(readBuild(root), { state: 'packaged', version: '9.9.9', commit, tree: null, source_epoch: null })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('/health carries the build, one release header names it, and the op names stay with the owner', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-test-'))
  const root = mkdtempSync(join(tmpdir(), 'op-build-'))
  release(root)
  const app = service(dir, undefined, undefined, undefined, undefined, { buildRoot: root })
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  })
  const protocol = { 'openpassword-protocol-version': '1' }
  const health = await app.inject('/health')
  assert.equal(health.statusCode, 200)
  assert.deepEqual(health.json().build, packaged)
  const { version, commit: running, released_at } = health.json()
  assert.deepEqual({ version, commit: running, released_at }, { version: 'v9.9.9', commit, released_at: '2025-10-09T08:53:20.000Z' })
  assert.equal(health.json().contract, undefined)
  assert.doesNotMatch(health.body, /secret-path|lockfile|node_binary/)
  // One canonical release identity: the existing header, and no second one.
  assert.match(String(health.headers['openpassword-release']), /^\d+\.\d+\.\d+/)
  assert.equal(health.headers['x-openpassword-build'], undefined)
  // The op names need an owner session: not anonymous, not any member.
  const path = '/admin/build'
  assert.equal((await app.inject({ method: 'GET', url: path, headers: protocol })).statusCode, 401)
  const login = async (token: string) => {
    const res = await app.inject({ method: 'POST', url: '/admin/login', payload: { token }, headers: protocol })
    assert.equal(res.statusCode, 200, res.body)
    return String(res.headers['set-cookie']).split(';')[0]
  }
  const owner = await login(readFileSync(join(dir, 'operator.token'), 'utf8'))
  const add = async (role: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/admin/members',
      payload: { label: role, role },
      headers: { ...protocol, cookie: owner, origin: 'http://localhost:3000' },
    })
    assert.equal(res.statusCode, 200, res.body)
    return await login(res.json().token)
  }
  for (const role of ['viewer', 'editor']) {
    const res = await app.inject({ method: 'GET', url: path, headers: { ...protocol, cookie: await add(role) } })
    assert.equal(res.statusCode, 403, role + ' ' + res.body)
    assert.doesNotMatch(res.body, /\.post|ops/)
  }
  const res = await app.inject({ method: 'GET', url: path, headers: { ...protocol, cookie: owner } })
  assert.equal(res.statusCode, 200, res.body)
  const { build, contract } = res.json()
  assert.deepEqual(build, packaged)
  const { providers } = await import('../packages/connectors/index.ts')
  assert.deepEqual(contract.ops, Object.values(providers).flatMap((p) => p.actions.map((a) => a.id)).sort())
  assert.ok(contract.ops.length > 0)
})

test('an upgrade asks a release that carries the build reader for its build, and an older one it does not', () => {
  const root = mkdtempSync(join(tmpdir(), 'op-release-'))
  try {
    const old = join(root, 'old'),
      current = join(root, 'current')
    mkdirSync(join(old, 'server'), { recursive: true })
    mkdirSync(join(current, 'server'), { recursive: true })
    writeFileSync(join(current, 'server/build-info.ts'), '// the reader')
    assert.equal(reportsBuild(old), false)
    assert.equal(reportsBuild(current), true)
    // Recovery and rollback to a release without the reader: its /health has no build and is not refused.
    assert.equal(buildProblem({ status: 'ok' }, '0.5.6', old), undefined)
    assert.equal(buildProblem({ status: 'ok' }, '0.4.1', old), undefined)
    const ok = { status: 'ok', build: { state: 'packaged', version: '0.5.7', commit, tree: null, source_epoch: null } }
    assert.equal(buildProblem(ok, '0.5.7', current), undefined)
    for (const bad of [
      { status: 'ok' }, // a release that has the reader and does not report
      { build: { state: 'checkout', version: '0.5.7' } },
      { build: { state: 'invalid', version: '0.5.7' } },
      { build: { state: 'packaged', version: '0.5.6', commit, tree: null, source_epoch: null } }, // the link points elsewhere
      undefined,
    ])
      assert.match(String(buildProblem(bad, '0.5.7', current)), /packaged build 0\.5\.7/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

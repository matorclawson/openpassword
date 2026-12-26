import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { assetNames, check, publish } from '../scripts/publish-release.ts'
import { legacyRead, parseManifest } from '../server/release-manifest.ts'

const version = '0.6.0'
const commit = 'b'.repeat(40)

// A directory as the build leaves it, a key of its own, and a `gh` that keeps what it is given.
function fixture(t: { after: (f: () => void) => void }, damage?: (store: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'op-publish-'))
  const store = mkdtempSync(join(tmpdir(), 'op-store-'))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(store, { recursive: true, force: true })
  })
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  writeFileSync(join(dir, 'release-public.pem'), publicKey.export({ type: 'spki', format: 'pem' }))
  writeFileSync(join(dir, `openpassword-${version}-linux-arm64.tar.gz`), 'archive')
  writeFileSync(join(dir, `openpassword-cli-v${version}.cjs`), 'cli')
  writeFileSync(join(dir, `openpassword-cli-v${version}.sig`), Buffer.from(cliSignature(privateKey)))
  writeFileSync(join(dir, 'NOTES.md'), '- A change.\n')
  let body = ''
  const calls: string[] = []
  const gh = (args: string[]) => {
    calls.push(args.slice(0, 3).join(' '))
    const path = args[1] ?? ''
    if (path.includes('/compare/')) return 'ahead\n'
    if (path.includes('/git/commits/')) return '2026-12-26T00:00:00Z\n'
    if (path.includes('/matching-refs/')) return '0\n'
    if (path.endsWith('/git/tags')) return 'tagobject\n'
    if (path.includes('/git/ref/tags/')) return 'tagobject\n'
    if (path.includes('/git/tags/')) return commit + '\n'
    if (args[1] === 'create') {
      body = readFileSync(args[args.indexOf('--notes-file') + 1], 'utf8')
      for (const file of args.slice(args.indexOf('--notes-file') + 2)) copyFileSync(file, join(store, basename(file)))
      damage?.(store)
    }
    if (args[1] === 'download')
      for (const name of assetNames(version)) copyFileSync(join(store, name), join(args.at(-1)!, name))
    if (args[1] === 'view') return body
    return ''
  }
  const run = (extra: Partial<Parameters<typeof publish>[0]> = {}) =>
    publish({ dir, version, commit, key: privateKey, gh, confirm: async () => true, ...extra })
  return { dir, store, publicKey, calls, run, body: () => body }
}
const cliSignature = (key: KeyObject) => sign(null, Buffer.from('cli'), key)

const created = (calls: string[]) => calls.some((c) => c.startsWith('release create'))

test('publishing writes a signed manifest and the notes lines, and both readers accept what it published', async (t) => {
  const f = fixture(t)
  await f.run()
  const manifest = parseManifest(readFileSync(join(f.store, 'MANIFEST.json'), 'utf8'))
  assert.deepEqual([manifest.version, manifest.commit, Object.keys(manifest.artifacts)], [version, commit, ['linux-arm64']])
  assert.equal(legacyRead(f.body(), 'arm64').sha256, manifest.artifacts['linux-arm64']!.sha256)
  assert.equal(legacyRead(f.body(), 'arm64').commit, commit)
  check(f.store, version, commit, f.publicKey, f.body())
  assert.throws(() => check(f.store, version, commit, f.publicKey, '- A change.\n'), /0\.5\.14 console could not read/)
  rmSync(join(f.store, 'MANIFEST.json.sig'))
  assert.throws(() => check(f.store, version, commit, f.publicKey, f.body()), /Missing asset: MANIFEST\.json\.sig/)
})

test('nothing is published without the key, the confirmation, clean notes and a commit on main', async (t) => {
  const other = generateKeyPairSync('ed25519').privateKey
  const wrongKey = fixture(t)
  await assert.rejects(wrongKey.run({ key: other }), /not the release key/)
  const unconfirmed = fixture(t)
  await assert.rejects(unconfirmed.run({ confirm: async () => false }), /nothing was published/)
  const handWritten = fixture(t)
  writeFileSync(join(handWritten.dir, 'NOTES.md'), 'Release commit: ' + commit + '\n')
  await assert.rejects(handWritten.run(), /must not carry/)
  const unsignedCli = fixture(t)
  writeFileSync(join(unsignedCli.dir, `openpassword-cli-v${version}.cjs`), 'changed')
  await assert.rejects(unsignedCli.run(), /CLI signature/)
  for (const f of [wrongKey, unconfirmed, handWritten, unsignedCli]) assert.equal(created(f.calls), false)
})

test('what is signed and uploaded is what the key holder confirmed, whatever happens to the build directory', async (t) => {
  const f = fixture(t)
  const archive = `openpassword-${version}-linux-arm64.tar.gz`
  let shown = ''
  await f.run({
    confirm: async (_name, digest) => {
      shown = digest
      writeFileSync(join(f.dir, archive), 'rebuilt meanwhile')
      return true
    },
  })
  assert.equal(readFileSync(join(f.store, archive), 'utf8'), 'archive')
  assert.equal(parseManifest(readFileSync(join(f.store, 'MANIFEST.json'), 'utf8')).artifacts['linux-arm64']!.sha256, shown)
})

test('what GitHub serves afterwards is checked too', async (t) => {
  const f = fixture(t, (store) => writeFileSync(join(store, `openpassword-${version}-linux-arm64.tar.gz`), 'other bytes'))
  await assert.rejects(f.run(), /PUBLISHED, but what was downloaded does not check/)
})

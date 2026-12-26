// Publishes a release, run by the holder of the release key. It writes the manifest and the notes lines itself, signs
// with that key, and refuses to create the release unless a console could install it; then it downloads what was
// published and checks again. Needs Node 24, this checkout and `gh`; no npm install.
//
//   node scripts/publish-release.ts DIR VERSION COMMIT KEY.pem
//
// DIR holds the built archives, the signed CLI, release-public.pem and NOTES.md (the changelog section).
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { signedMessage } from '../deploy/upgrade-apply.ts'
import {
  archiveName,
  buildManifest,
  legacyRead,
  manifestName,
  noteLines,
  parseManifest,
  signedBy,
  type Platform,
} from '../server/release-manifest.ts'
import { admit, repository, type Release } from '../server/updates.ts'

// Every architecture here must be built, signed, listed in the manifest and named in the notes.
export const shipped: Platform[] = ['linux-arm64']
export const notesFile = 'RELEASE-NOTES.md'

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
const signature = (key: KeyObject, bytes: Buffer) => sign(null, bytes, key).toString('base64')

export const assetNames = (version: string) => [
  `openpassword-cli-v${version}.cjs`,
  `openpassword-cli-v${version}.sig`,
  'release-public.pem',
  ...shipped.flatMap((p) => [archiveName(version, p), archiveName(version, p) + '.sig']),
  manifestName,
  manifestName + '.sig',
  'SHA256SUMS',
]

// Writes everything that is published beside the built files.
export function prepare(dir: string, version: string, commit: string, releasedAt: string, key: KeyObject) {
  const digests = Object.fromEntries(shipped.map((p) => [p, sha256(join(dir, archiveName(version, p)))]))
  const manifest = buildManifest(version, commit, releasedAt, digests)
  for (const p of shipped) {
    const name = archiveName(version, p)
    writeFileSync(join(dir, name + '.sig'), signature(key, Buffer.from(signedMessage(name, version, commit, digests[p]))))
  }
  writeFileSync(join(dir, manifestName), manifest)
  writeFileSync(join(dir, manifestName + '.sig'), signature(key, Buffer.from(manifest)))
  const notes = readFileSync(join(dir, 'NOTES.md'), 'utf8')
  if (/^(Release commit|Archive digest)/m.test(notes)) throw Error('NOTES.md must not carry the lines this script writes')
  writeFileSync(join(dir, notesFile), notes.replace(/\n*$/, '\n\n') + noteLines(parseManifest(manifest)))
  writeFileSync(
    join(dir, 'SHA256SUMS'),
    assetNames(version)
      .filter((n) => n !== 'SHA256SUMS')
      .map((n) => sha256(join(dir, n)) + '  ' + n + '\n')
      .join(''),
  )
}

// What must hold before publishing, and again of what was downloaded afterwards.
export function check(dir: string, version: string, commit: string, key: KeyObject, notes: string) {
  const names = assetNames(version)
  for (const n of names) if (!existsSync(join(dir, n))) throw Error('Missing asset: ' + n)
  for (const line of readFileSync(join(dir, 'SHA256SUMS'), 'utf8').trim().split('\n')) {
    const [digest, name] = line.split('  ')
    if (sha256(join(dir, name)) !== digest) throw Error('SHA256SUMS does not match ' + name)
  }
  const bytes = readFileSync(join(dir, manifestName))
  const signed = readFileSync(join(dir, manifestName + '.sig'), 'utf8')
  const manifest = parseManifest(bytes.toString('utf8'))
  if (manifest.version !== version || manifest.commit !== commit) throw Error('The manifest names another release')
  if (Object.keys(manifest.artifacts).sort().join() !== [...shipped].sort().join())
    throw Error('The manifest does not list exactly: ' + shipped.join(', '))
  const cli = `openpassword-cli-v${version}`
  if (!signedBy(key, readFileSync(join(dir, cli + '.cjs')), readFileSync(join(dir, cli + '.sig')).toString('base64')))
    throw Error('The CLI signature does not verify')
  const release: Release = {
    version,
    notes,
    url: '',
    published: '',
    assets: names.map((name) => ({ name, url: '', size: statSync(join(dir, name)).size })),
  }
  for (const platform of shipped) {
    const name = archiveName(version, platform)
    const digest = sha256(join(dir, name))
    const arch = platform.slice('linux-'.length)
    // The console's own reader, then the one consoles up to 0.5.14 have.
    const admitted = admit(release, { bytes, signature: signed }, { key }, arch)
    if ('blocked' in admitted) throw Error('A console would refuse it: ' + admitted.blocked)
    if (admitted.sha256 !== digest) throw Error('The manifest digest is not that of ' + name)
    const legacy = legacyRead(notes, arch)
    if (legacy.commit !== commit || legacy.sha256 !== digest)
      throw Error('A 0.5.14 console could not read the notes for ' + platform)
    if (!signedBy(key, Buffer.from(signedMessage(name, version, commit, digest)), readFileSync(join(dir, name + '.sig'), 'utf8')))
      throw Error('The signature of ' + name + ' does not verify')
  }
}

// What the key holder provides. Everything else is written here.
const builtNames = (version: string) => [
  `openpassword-cli-v${version}.cjs`,
  `openpassword-cli-v${version}.sig`,
  'release-public.pem',
  'NOTES.md',
  ...shipped.map((p) => archiveName(version, p)),
]

type Options = {
  dir: string
  version: string
  commit: string
  key: KeyObject
  gh: (args: string[]) => string
  // Shown each digest; answers whether it is the one the key holder was told.
  confirm: (name: string, digest: string) => Promise<boolean>
}

// Confirmed, signed and uploaded from a copy only this user can write, so a rebuild meanwhile changes nothing.
export async function publish(options: Options) {
  const staged = mkdtempSync(join(tmpdir(), 'op-release-'))
  try {
    for (const name of builtNames(options.version)) copyFileSync(join(options.dir, name), join(staged, name))
    await publishStaged({ ...options, dir: staged })
  } finally {
    rmSync(staged, { recursive: true, force: true })
  }
}

async function publishStaged(options: Options) {
  const { dir, version, commit, key, gh, confirm } = options
  const tag = 'v' + version
  const publicKey = createPublicKey(key)
  const published = createPublicKey(readFileSync(join(dir, 'release-public.pem')))
  if (!publicKey.equals(published)) throw Error('This private key is not the release key that release-public.pem names')
  if (!['identical', 'ahead'].includes(gh(['api', `repos/${repository}/compare/${commit}...main`, '--jq', '.status']).trim()))
    throw Error('The commit is not on main')
  const releasedAt = gh(['api', `repos/${repository}/git/commits/${commit}`, '--jq', '.committer.date']).trim()
  for (const p of shipped) {
    const name = archiveName(version, p)
    if (!(await confirm(name, sha256(join(dir, name))))) throw Error('Not confirmed; nothing was published')
  }
  prepare(dir, version, commit, releasedAt, key)
  const notes = readFileSync(join(dir, notesFile), 'utf8')
  check(dir, version, commit, publicKey, notes)

  const ref = `repos/${repository}/git/matching-refs/tags/${tag}`
  if (gh(['api', ref, '--jq', `[.[] | select(.ref=="refs/tags/${tag}")] | length`]).trim() === '0') {
    const object = gh(['api', `repos/${repository}/git/tags`, '-f', 'tag=' + tag, '-f', 'message=OpenPassword ' + version, '-f', 'object=' + commit, '-f', 'type=commit', '--jq', '.sha']).trim()
    gh(['api', `repos/${repository}/git/refs`, '-f', 'ref=refs/tags/' + tag, '-f', 'sha=' + object])
  }
  const object = gh(['api', `repos/${repository}/git/ref/tags/${tag}`, '--jq', 'select(.object.type=="tag") | .object.sha']).trim()
  if (!object || gh(['api', `repos/${repository}/git/tags/${object}`, '--jq', '.object.sha']).trim() !== commit)
    throw Error('Tag ' + tag + ' does not point at the release commit')
  gh(['release', 'create', tag, '--repo', repository, '--verify-tag', '--title', 'OpenPassword ' + version, '--notes-file', join(dir, notesFile), ...assetNames(version).map((n) => join(dir, n))])

  const back = mkdtempSync(join(tmpdir(), 'op-published-'))
  try {
    gh(['release', 'download', tag, '--repo', repository, '--dir', back])
    check(back, version, commit, publicKey, gh(['release', 'view', tag, '--repo', repository, '--json', 'body', '--jq', '.body']))
  } catch (e) {
    throw Error('PUBLISHED, but what was downloaded does not check: ' + (e as Error).message)
  } finally {
    rmSync(back, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
  const [dir, version, commit, keyFile] = process.argv.slice(2)
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '') || !/^[a-f0-9]{40}$/.test(commit ?? '') || !keyFile)
    throw Error('Usage: node scripts/publish-release.ts DIR VERSION COMMIT KEY.pem')
  if (process.getuid?.() === 0) throw Error('Do not run this as root')
  const gh = (args: string[]) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 1 << 26 })
  if (gh(['api', 'user', '--jq', '.login']).trim() !== repository.split('/')[0])
    throw Error('Sign in to gh as ' + repository.split('/')[0])
  const ask = createInterface({ input: process.stdin, output: process.stdout })
  try {
    await publish({
      dir,
      version,
      commit,
      key: createPrivateKey(readFileSync(keyFile)),
      gh,
      confirm: async (name, digest) => {
        console.log(name + '\n  sha256 ' + digest)
        return (await ask.question('Type the first 12 characters of the digest you were sent: ')) === digest.slice(0, 12)
      },
    })
    console.log('PUBLISHED v' + version)
  } finally {
    ask.close()
  }
}

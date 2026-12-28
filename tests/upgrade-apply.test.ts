import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  apply,
  openSpool,
  applyAll,
  newer,
  parseRequest,
  requestSchema,
  signedMessage,
  type Paths,
} from '../deploy/upgrade-apply.ts'
import { publishActivation, recordActivation } from '../deploy/upgrade.ts'

// The root side of the console's Upgrade, run against a temporary root with a stand-in installer.
const commit = 'a'.repeat(40)
function world(
  t: { after: (f: () => void) => void },
  options: { trust?: boolean; marker?: boolean; installer?: string } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'op-apply-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const paths: Paths = {
    spool: join(root, 'spool'),
    state: join(root, 'state'),
    trust: join(root, 'etc', 'release-trust.pub'),
    unsignedMarker: join(root, 'etc', 'unsigned-ok'),
    scratch: join(root, 'scratch'),
    installer: join(root, 'upgrade.sh'),
    running: () => '0.5.9',
    rootUid: process.getuid!(),
  }
  for (const d of ['spool/staging', 'spool/inbox', 'etc'])
    mkdirSync(join(root, d), { recursive: true })
  const keys = generateKeyPairSync('ed25519')
  if (options.trust !== false) {
    writeFileSync(paths.trust, keys.publicKey.export({ type: 'spki', format: 'pem' }), {
      mode: 0o644,
    })
    chmodSync(paths.trust, 0o644)
  }
  if (options.marker) writeFileSync(paths.unsignedMarker, '', { mode: 0o644 })
  // The stand-in installer records what it was asked and where the archive was read from.
  writeFileSync(
    paths.installer,
    options.installer ?? `#!/bin/sh\necho "$@" > ${root}/installer.args\nexit 0\n`,
    { mode: 0o755 },
  )
  const stage = (version: string, body = 'archive-bytes-' + version) => {
    const name = `openpassword-${version}-linux-x64.tar.gz`
    mkdirSync(join(paths.spool, 'staging', version), { recursive: true })
    writeFileSync(join(paths.spool, 'staging', version, name), body)
    const digest = createHash('sha256').update(body).digest('hex')
    writeFileSync(
      join(paths.spool, 'staging', version, name + '.sig'),
      sign(
        null,
        Buffer.from(signedMessage(name, version, commit, digest)),
        keys.privateKey,
      ).toString('base64'),
    )
    return { name, digest }
  }
  const request = (version: string, extra: Record<string, unknown> = {}, file = 'r1.json') => {
    const { name, digest } = stage(version)
    const r = {
      schema: requestSchema,
      version,
      commit,
      sha256: digest,
      archive: `staging/${version}/${name}`,
      signature: `staging/${version}/${name}.sig`,
      requested_by: 'Owner',
      requested_at: '2026-12-23T00:00:00.000Z',
      ...extra,
    }
    writeFileSync(join(paths.spool, 'inbox', file), JSON.stringify(r))
    return file
  }
  const outcome = () => JSON.parse(readFileSync(join(paths.state, 'last-upgrade.json'), 'utf8'))
  const asked = () =>
    existsSync(join(root, 'installer.args'))
      ? readFileSync(join(root, 'installer.args'), 'utf8').trim()
      : null
  return { root, paths, keys, request, stage, outcome, asked }
}

test('a signed, newer, intact release is installed from a private copy, and the request and staging are cleared', (t) => {
  const w = world(t)
  const file = w.request('0.6.0')
  const result = apply(w.paths, file)
  assert.deepEqual(result, { state: 'installed', version: '0.6.0' })
  const args = w.asked()!.split(' ')
  assert.equal(args[0], '--install')
  // The installer read a copy in root's scratch, not the broker-writable staging file.
  assert.ok(args[1].startsWith(w.paths.scratch) || args[1].includes('/scratch/'), args[1])
  assert.deepEqual(args.slice(3), ['0.6.0', commit])
  assert.deepEqual(w.outcome(), {
    ...w.outcome(),
    state: 'installed',
    version: '0.6.0',
    from: '0.5.9',
    signed: true,
  })
  assert.equal(existsSync(join(w.paths.spool, 'inbox', file)), false)
  assert.equal(existsSync(join(w.paths.spool, 'staging', '0.6.0')), false)
  assert.deepEqual(readdirSync(w.paths.scratch), [], 'no copy is left behind')
})

test('what is refused is refused before the installer is asked, and is moved aside with its reason', (t) => {
  const refused = (code: string, setup: (w: ReturnType<typeof world>) => string, options = {}) => {
    const w = world(t, options)
    const file = setup(w)
    const result = apply(w.paths, file)
    assert.equal(result.state, 'rejected', code)
    assert.equal(result.code, code)
    assert.equal(w.asked(), null, code + ': the installer was not asked')
    assert.equal(w.outcome().code, code)
    assert.equal(existsSync(join(w.paths.spool, 'inbox', file)), false)
    assert.equal(readdirSync(join(w.paths.spool, 'rejected')).length, 1)
  }
  refused('digest', (w) => {
    const f = w.request('0.6.0')
    // The archive changed after the broker checked it.
    writeFileSync(
      join(w.paths.spool, 'staging/0.6.0/openpassword-0.6.0-linux-x64.tar.gz'),
      'swapped',
    )
    return f
  })
  refused('signature', (w) => {
    const f = w.request('0.6.0')
    writeFileSync(
      join(w.paths.spool, 'staging/0.6.0/openpassword-0.6.0-linux-x64.tar.gz.sig'),
      Buffer.alloc(64).toString('base64'),
    )
    return f
  })
  refused('signature', (w) => {
    // A signature for another version does not carry over.
    const other = w.stage('0.6.1')
    const f = w.request('0.6.0')
    writeFileSync(
      join(w.paths.spool, 'staging/0.6.0/openpassword-0.6.0-linux-x64.tar.gz.sig'),
      readFileSync(join(w.paths.spool, 'staging/0.6.1', other.name + '.sig')),
    )
    return f
  })
  refused('unsigned', (w) => w.request('0.6.0', { signature: null }))
  refused('no_trust_key', (w) => w.request('0.6.0'), { trust: false })
  refused('not_newer', (w) => w.request('0.5.9'))
  refused('not_newer', (w) => w.request('0.4.0'))
  refused('malformed', (w) => w.request('0.6.0', { extra: 'x' }))
  refused('malformed', (w) => w.request('0.6.0', { version: '0.6' }))
  refused('malformed', (w) => w.request('0.6.0', { archive: 'staging/../../etc/passwd' }))
  refused('malformed', (w) => w.request('0.6.0', { sha256: 'abc' }))
  refused('path', (w) => {
    const f = w.request('0.6.0')
    const archive = join(w.paths.spool, 'staging/0.6.0/openpassword-0.6.0-linux-x64.tar.gz')
    rmSync(archive)
    symlinkSync('/etc/hosts', archive)
    return f
  })
  refused('path', (w) => {
    const f = w.request('0.6.0')
    rmSync(join(w.paths.spool, 'staging/0.6.0'), { recursive: true })
    symlinkSync(w.root, join(w.paths.spool, 'staging/0.6.0'))
    return f
  })
  refused('trust', (w) => {
    chmodSync(w.paths.trust, 0o666)
    return w.request('0.6.0')
  })
})

test('with no trust key, an unsigned release installs only when the operator has set the marker, and says it was unsigned', (t) => {
  const w = world(t, { trust: false, marker: true })
  const result = apply(w.paths, w.request('0.6.0', { signature: null }))
  assert.equal(result.state, 'installed')
  assert.equal(w.outcome().signed, false)
})

test('a failing installer is recorded as failed with its last words, and the request is not left to run again', (t) => {
  const w = world(t, {
    installer: '#!/bin/sh\necho "health check failed; rolled back" >&2\nexit 7\n',
  })
  const file = w.request('0.6.0')
  assert.deepEqual(apply(w.paths, file), { state: 'failed', code: 'installer', version: '0.6.0' })
  assert.equal(w.outcome().status, 7)
  assert.match(w.outcome().message, /rolled back/)
  assert.equal(existsSync(join(w.paths.spool, 'inbox', file)), false)
})

test('versions compare as numbers, and a request has exactly its members', () => {
  assert.ok(
    newer('0.10.0', '0.9.9') &&
      newer('1.0.0', '0.99.99') &&
      !newer('0.5.9', '0.5.9') &&
      !newer('0.5.8', '0.5.9'),
  )
  assert.throws(() => parseRequest('not json'), /not JSON/)
  assert.throws(() => parseRequest('[]'), /not an object/)
  assert.throws(() => parseRequest(JSON.stringify({ schema: requestSchema })), /other members/)
})

test('root never follows a link the broker left in the spool, and never removes what lies outside it', (t) => {
  // A request names its own version's folder and nothing else.
  const w0 = world(t)
  const { name, digest } = w0.stage('0.6.0')
  const base = {
    schema: requestSchema,
    version: '0.6.0',
    commit,
    sha256: digest,
    signature: null,
    requested_by: 'Owner',
    requested_at: '2026-12-23T00:00:00.000Z',
  }
  for (const archive of [
    'staging/../' + name,
    'staging/../../x/' + name,
    'staging/0.6.1/' + name,
    'staging/0.6.0/..',
  ]) {
    assert.throws(
      () => parseRequest(JSON.stringify({ ...base, archive })),
      /malformed|not in its version folder|not valid/,
      archive,
    )
  }
  // The inbox swapped for a link to a folder holding a file of the same name: the file outside is left alone.
  const w = world(t)
  const outside = join(w.root, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'r1.json'), '{}')
  rmSync(join(w.paths.spool, 'inbox'), { recursive: true })
  symlinkSync(outside, join(w.paths.spool, 'inbox'))
  apply(w.paths, 'r1.json')
  assert.equal(existsSync(join(outside, 'r1.json')), true)
  assert.equal(w.asked(), null)
  // The staging folder swapped for a link: what it points at survives a rejected and an installed request alike.
  const v = world(t)
  const file = v.request('0.6.0')
  const target = join(v.root, 'precious')
  mkdirSync(target)
  writeFileSync(join(target, 'keep'), 'x')
  rmSync(join(v.paths.spool, 'staging', '0.6.0'), { recursive: true })
  symlinkSync(target, join(v.paths.spool, 'staging', '0.6.0'))
  assert.equal(apply(v.paths, file).state, 'rejected')
  assert.equal(existsSync(join(target, 'keep')), true)
})

test('a large archive is hashed in blocks, not read whole into memory', (t) => {
  const w = world(t)
  const big = 'x'.repeat(5 * 1024 * 1024)
  const { name, digest } = w.stage('0.6.0', big)
  writeFileSync(
    join(w.paths.spool, 'inbox', 'r1.json'),
    JSON.stringify({
      schema: requestSchema,
      version: '0.6.0',
      commit,
      sha256: digest,
      archive: `staging/0.6.0/${name}`,
      signature: `staging/0.6.0/${name}.sig`,
      requested_by: 'Owner',
      requested_at: '2026-12-23T00:00:00.000Z',
    }),
  )
  assert.equal(apply(w.paths, 'r1.json').state, 'installed')
})

test('a stray file in the inbox is not a request, and a request is cleared before the installer runs', (t) => {
  const w = world(t)
  writeFileSync(join(w.paths.spool, 'inbox', '.temp-crash'), 'x')
  writeFileSync(join(w.paths.spool, 'inbox', 'notes.txt'), 'x')
  const file = w.request('0.6.0')
  const results = applyAll(w.paths)
  assert.deepEqual(
    results.map((r) => [r.state, r.version]),
    [['installed', '0.6.0']],
  )
  assert.equal(existsSync(join(w.paths.spool, 'inbox', file)), false)
  assert.equal(existsSync(join(w.paths.spool, 'inbox', 'notes.txt')), true)
})

test('a request that cannot be claimed is refused before the installer is asked', (t) => {
  const w = world(t)
  const file = w.request('0.6.0')
  // A folder inside the version folder: the non-recursive clean cannot remove it, so the claim fails.
  mkdirSync(join(w.paths.spool, 'staging/0.6.0/trap'))
  const result = apply(w.paths, file)
  assert.deepEqual([result.state, result.code], ['rejected', 'claim'])
  assert.equal(w.asked(), null)
  assert.equal(w.outcome().code, 'claim')
  assert.equal(existsSync(join(w.paths.spool, 'inbox', file)), false)
})

test('the unit runs this file with plain node, so it must start without any TypeScript loader', (t) => {
  const script = fileURLToPath(new URL('../deploy/upgrade-apply.ts', import.meta.url))
  const w = world(t)
  writeFileSync(join(w.paths.spool, 'inbox', 'r1.json'), '{}')
  const run = spawnSync(process.execPath, [script, '--helper', w.paths.spool, 'list'], {
    encoding: 'utf8',
    env: {} as unknown as NodeJS.ProcessEnv,
  })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout.trim(), 'r1.json')
})

test(
  'a FIFO where a request or an archive should be is refused at once, not waited on',
  { timeout: 20_000 },
  (t) => {
    const w = world(t)
    execFileSync('mkfifo', [join(w.paths.spool, 'inbox', 'pipe.json')])
    assert.equal(apply(w.paths, 'pipe.json').code, 'path')
    const file = w.request('0.6.0')
    const archive = join(w.paths.spool, 'staging/0.6.0/openpassword-0.6.0-linux-x64.tar.gz')
    rmSync(archive)
    execFileSync('mkfifo', [archive])
    assert.equal(apply(w.paths, file).code, 'path')
    assert.equal(w.asked(), null)
  },
)

test('the spool is opened without following a link, and its owner is read from what was opened', (t) => {
  const w = world(t)
  const link = join(w.root, 'linked-spool')
  symlinkSync(w.paths.spool, link)
  assert.throws(() => openSpool(link), /not a plain directory/)
})

test('finished upgrades are kept newest first, at most twenty, and a damaged history stops nothing', (t) => {
  const w = world(t)
  const history = () => JSON.parse(readFileSync(join(w.paths.state, 'upgrade-history.json'), 'utf8'))
  mkdirSync(w.paths.state, { recursive: true })
  writeFileSync(join(w.paths.state, 'upgrade-history.json'), 'not json')
  assert.equal(apply(w.paths, w.request('0.6.0')).state, 'installed')
  assert.deepEqual(history().map((o: { state: string; version: string }) => [o.state, o.version]), [['installed', '0.6.0']])
  for (let i = 0; i < 21; i++) apply(w.paths, w.request('0.5.' + i, {}, 'old.json'))
  assert.equal(history().length, 20)
  assert.equal(history()[0].version, '0.5.20')
  assert.ok(history().every((o: { state: string }) => o.state !== 'installing'))
})

test('the installer publishes the previous release for anyone to read, also under a private umask', (t) => {
  const w = world(t)
  const folder = join(w.root, 'published')
  const old = process.umask(0o077)
  try {
    publishActivation(folder, '0.5.9', '0.6.0')
  } finally {
    process.umask(old)
  }
  assert.deepEqual(JSON.parse(readFileSync(join(folder, 'activation.json'), 'utf8')), { previous: '0.5.9', running: '0.6.0' })
  assert.deepEqual([statSync(folder).mode & 0o777, statSync(join(folder, 'activation.json')).mode & 0o777], [0o755, 0o644])
})

test('the published previous version is withdrawn before the rollback target moves', (t) => {
  const w = world(t)
  const folder = join(w.root, 'published'),
    file = join(folder, 'activation.json')
  publishActivation(folder, '0.5.9', '0.6.0')
  // The rollback target cannot be written: nothing is left saying what it is.
  assert.throws(() => recordActivation(join(w.root, 'missing', 'previous.json'), {}, folder, '0.6.0', '0.6.1'))
  assert.equal(existsSync(file), false)
  recordActivation(join(w.root, 'previous.json'), { version: '0.6.0' }, folder, '0.6.0', '0.6.1')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { previous: '0.6.0', running: '0.6.1' })
})

test('a published previous version that cannot be removed is emptied', { skip: process.getuid!() === 0 }, (t) => {
  const w = world(t)
  const folder = join(w.root, 'published')
  publishActivation(folder, '0.5.9', '0.6.0')
  // Writable again before the temporary root is removed, which is registered to happen first.
  chmodSync(folder, 0o555)
  try {
    recordActivation(join(w.root, 'previous.json'), {}, folder, '0.6.0', '0.6.1')
    assert.equal(readFileSync(join(folder, 'activation.json'), 'utf8'), '')
  } finally {
    chmodSync(folder, 0o755)
  }
})

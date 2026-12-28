import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseRelease, readTrust, updates } from '../server/updates.ts'
import { buildManifest, parseManifest } from '../server/release-manifest.ts'
import { parseRequest } from '../deploy/upgrade-apply.ts'
import { service } from '../server/service.ts'

// A GitHub that is a function: the latest release, its assets, and where each is "served from".
const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
const commit = 'b'.repeat(40)
const body = 'archive-bytes-0.6.0'
const digest = createHash('sha256').update(body).digest('hex')
const shown = { commit, sha256: digest }
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const manifestText = buildManifest('0.6.0', commit, '2026-12-23T00:00:00Z', { [`linux-${arch}`]: digest })
const signed = (text: string) => sign(null, Buffer.from(text), privateKey).toString('base64')
const asset = (name: string, path: string, size = 88) => ({
  name,
  browser_download_url: 'https://github.com/dl/' + path,
  size,
})
const assets = [
  asset(`openpassword-0.6.0-linux-${arch}.tar.gz`, 'archive', body.length),
  asset(`openpassword-0.6.0-linux-${arch}.tar.gz.sig`, 'sig'),
  asset('MANIFEST.json', 'manifest'),
  asset('MANIFEST.json.sig', 'manifest-sig'),
]
const release = (extra: Record<string, unknown> = {}) => ({
  tag_name: 'v0.6.0',
  html_url: 'https://github.com/rodriveracom/openpassword/releases/tag/v0.6.0',
  published_at: '2026-12-23T00:00:00Z',
  body: 'Changes.\n',
  assets,
  ...extra,
})
function github(
  t: { after: (f: () => void) => void },
  options: {
    latest?: () => Response
    host?: string
    archive?: string
    identity?: string
    manifest?: string
    manifestSignature?: string
    // What stands on the server: the release key, the opt-in, both or neither.
    trust?: ('key' | 'marker')[]
  } = {},
) {
  const home = mkdtempSync(join(tmpdir(), 'op-updates-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const asked: string[] = []
  const trustKey = join(home, 'release-trust.pub')
  const unsignedMarker = join(home, 'release-trust.unsigned-ok')
  if ((options.trust ?? ['key']).includes('key'))
    writeFileSync(trustKey, publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o644 })
  if (options.trust?.includes('marker')) writeFileSync(unsignedMarker, '', { mode: 0o644 })
  const served = (text: string, url: string, headers: Record<string, string> = {}) => {
    const r = new Response(text, { headers })
    Object.defineProperty(r, 'url', { value: url })
    return r
  }
  const fetcher = (async (input: string | URL | Request) => {
    const url = String(input)
    asked.push(url)
    if (url.endsWith('/releases/latest')) return options.latest?.() ?? Response.json(release())
    if (url.endsWith('/dl/archive'))
      return new Response(null, {
        status: 302,
        headers: {
          location: 'https://' + (options.host ?? 'objects.githubusercontent.com') + '/x',
        },
      })
    if (url.endsWith('/x')) return served(options.archive ?? body, url)
    if (url.endsWith('/dl/sig'))
      return served('c2lnbmF0dXJl', 'https://objects.githubusercontent.com/s')
    if (url.endsWith('/dl/manifest')) return served(options.manifest ?? manifestText, url)
    if (url.endsWith('/dl/manifest-sig'))
      return served(options.manifestSignature ?? signed(options.manifest ?? manifestText), url)
    return new Response('no', { status: 404 })
  }) as typeof fetch
  const u = updates({
    home,
    fetch: fetcher,
    identity: () => options.identity ?? '0.5.9+aaaaaaaaaaaa',
    outcome: join(home, 'last-upgrade.json'),
    platform: 'linux',
    arch,
    trustKey,
    unsignedMarker,
    rootUid: process.getuid!(),
  })
  return { home, u, asked, trustKey, unsignedMarker }
}

test('the latest release is read from its signed manifest, never from its notes', async (t) => {
  const g = github(t)
  const c = await g.u.check()
  assert.equal(c.running, '0.5.9')
  assert.equal(c.newer, true)
  assert.deepEqual(
    [c.latest?.version, c.latest?.signed, c.latest?.installable, c.latest?.blocked, c.latest?.commit, c.latest?.sha256],
    ['0.6.0', true, true, null, commit, digest],
  )
  // A draft, a prerelease, and a tag that is not a version are not releases to install.
  assert.equal(parseRelease(release({ draft: true })), undefined)
  assert.equal(parseRelease(release({ prerelease: true })), undefined)
  assert.equal(parseRelease(release({ tag_name: 'nightly' })), undefined)
  // Notes that name a digest and a commit are not a manifest.
  const notes = `Release commit: ${commit}\nArchive digest (sha256, linux-${arch}): ${digest}\n`
  const bare = github(t, { latest: () => Response.json(release({ body: notes, assets: assets.slice(0, 2) })) })
  const shownBare = (await bare.u.check()).latest!
  assert.equal(shownBare.installable, false)
  assert.match(shownBare.blocked!, /does not have both MANIFEST\.json/)
  await assert.rejects(bare.u.stage('0.6.0', 'Owner', shown), /does not have both/)
  // One of the pair is no better.
  const half = github(t, { latest: () => Response.json(release({ assets: assets.slice(0, 3) })) })
  assert.match((await half.u.check()).latest!.blocked!, /does not have both/)
  // The same version running is not an update, and nothing is fetched or refused for it.
  const same = github(t, { identity: '0.6.0+aaaaaaaaaaaa' })
  const up = await same.u.check()
  assert.deepEqual([up.newer, up.latest?.blocked], [false, null])
  // A checkout cannot be upgraded here.
  assert.equal((await github(t, { identity: '0.5.9' }).u.check()).updatable, false)
})

test('a release from before signed manifests is shown and never installed; from 0.5.15 on one is required', async (t) => {
  const at = (version: string) =>
    github(t, {
      identity: '0.5.9+aaaaaaaaaaaa',
      latest: () => Response.json(release({ tag_name: 'v' + version, assets: [] })),
    })
  assert.match((await at('0.5.14').u.check()).latest!.blocked!, /predates signed manifests/)
  assert.match((await at('0.5.15').u.check()).latest!.blocked!, /does not have both/)
})

test('a manifest that is wrong in any part is refused, whatever else the release says', async (t) => {
  const good = JSON.parse(manifestText)
  const entry = good.artifacts[`linux-${arch}`]
  const other = arch === 'arm64' ? 'x64' : 'arm64'
  const wrong: [object | string, RegExp][] = [
    ['not json', /not JSON/],
    [{ ...good, extra: 1 }, /does not have exactly/],
    [{ ...good, schema: 'zeo.release-manifest/v2' }, /Unknown manifest version/],
    [{ ...good, product: 'another' }, /another product/],
    [{ ...good, commit: commit.toUpperCase() }, /commit is not valid/],
    [{ ...good, released_at: 'yesterday' }, /released_at is not valid/],
    [{ ...good, artifacts: {} }, /lists no artifact/],
    [{ ...good, artifacts: { 'linux-riscv': entry } }, /Unknown platform/],
    [{ ...good, artifacts: { [`linux-${arch}`]: { ...entry, file: 'other.tar.gz' } } }, /does not name/],
    [{ ...good, artifacts: { [`linux-${arch}`]: { ...entry, sha256: 'x' } } }, /sha256 is not valid/],
    [buildManifest('0.6.1', commit, good.released_at, { [`linux-${arch}`]: digest }), /is for v0\.6\.1/],
    [buildManifest('0.6.0', commit, good.released_at, { [`linux-${other}`]: digest }), new RegExp('no build for linux-' + arch)],
  ]
  for (const [value, message] of wrong) {
    const manifest = typeof value === 'string' ? value : JSON.stringify(value)
    const g = github(t, { manifest })
    assert.match((await g.u.check()).latest!.blocked!, message, manifest)
    await assert.rejects(g.u.stage('0.6.0', 'Owner', shown), message)
  }
  assert.throws(() => parseManifest('[]'), /not an object/)
  const forged = github(t, { manifestSignature: Buffer.from('not it').toString('base64') })
  assert.match((await forged.u.check()).latest!.blocked!, /signature does not verify/)
  const huge = github(t, { manifest: 'x'.repeat(70000) })
  assert.match((await huge.u.check()).latest!.blocked!, /larger than allowed/)
  const elsewhere = github(t, {
    latest: () =>
      Response.json(
        release({ assets: [...assets.slice(0, 2), { ...assets[2], browser_download_url: 'https://evil.example/m' }, assets[3]] }),
      ),
  })
  assert.match((await elsewhere.u.check()).latest!.blocked!, /unexpected address/)
  assert.equal(elsewhere.asked.some((url) => url.includes('evil.example')), false)
  const gone = github(t, {
    latest: () =>
      Response.json(release({ assets: [...assets.slice(0, 2), asset('MANIFEST.json', 'gone'), assets[3]] })),
  })
  assert.match((await gone.u.check()).latest!.blocked!, /did not serve MANIFEST\.json/)
})

test('the release key and the unsigned opt-in decide as the root unit will, and are read again at staging', async (t) => {
  const state = async (g: ReturnType<typeof github>) => {
    const latest = (await g.u.check()).latest!
    return [latest.installable, latest.signed, latest.blocked]
  }
  assert.deepEqual(await state(github(t, { trust: ['key'] })), [true, true, null])
  // The opt-in does not turn off a key that is there.
  assert.deepEqual(await state(github(t, { trust: ['key', 'marker'], manifestSignature: 'AAAA' })), [
    false,
    false,
    'The manifest signature does not verify against the release key on this server',
  ])
  assert.deepEqual(await state(github(t, { trust: ['marker'], manifestSignature: 'AAAA' })), [true, false, null])
  const none = await state(github(t, { trust: [] }))
  assert.match(String(none[2]), /trust is not set up/)
  await assert.rejects(github(t, { trust: [] }).u.stage('0.6.0', 'Owner', shown), /trust is not set up/)
  const open = github(t)
  chmodSync(open.trustKey, 0o666)
  assert.match(String((await state(open))[2]), /owned by root/)
  const garbage = github(t)
  writeFileSync(garbage.trustKey, 'not a key')
  assert.match(String((await state(garbage))[2]), /cannot be read as a public key/)
  // Taken away after the page was shown: staging looks again.
  const changed = github(t)
  assert.equal((await changed.u.check()).latest!.installable, true)
  rmSync(changed.trustKey)
  await assert.rejects(changed.u.stage('0.6.0', 'Owner', shown), /trust is not set up/)
  assert.equal('unavailable' in readTrust(join(changed.home, 'last-upgrade.json', 'x'), changed.unsignedMarker), true)
})

test('a rate limit or an unreachable GitHub is said in words', async (t) => {
  assert.match(
    (await github(t, { latest: () => new Response('', { status: 403 }) }).u.check()).problem,
    /limiting/,
  )
  const down = updates({
    home: mkdtempSync(join(tmpdir(), 'op-u-')),
    fetch: (async () => {
      throw new Error('blocked')
    }) as typeof fetch,
    identity: () => '0.5.9+aaaaaaaaaaaa',
    platform: 'linux',
    arch,
  })
  assert.match((await down.check()).problem, /filter may block api\.github\.com/)
})

test('staging downloads the archive and signature, checks the digest, and leaves one typed request', async (t) => {
  const g = github(t)
  assert.deepEqual(await g.u.stage('0.6.0', 'Owner', shown), { queued: true, version: '0.6.0' })
  const files = readdirSync(join(g.home, 'updates', 'staging', '0.6.0')).sort()
  assert.deepEqual(files, [
    `openpassword-0.6.0-linux-${arch}.tar.gz`,
    `openpassword-0.6.0-linux-${arch}.tar.gz.sig`,
  ])
  const request = parseRequest(readFileSync(join(g.home, 'updates', 'inbox', '0.6.0.json'), 'utf8'))
  assert.deepEqual(
    [request.version, request.commit, request.sha256, request.signature !== null],
    ['0.6.0', commit, digest, true],
  )
  // One at a time.
  await assert.rejects(g.u.stage('0.6.0', 'Owner', shown), /already waiting/)
})

test('what the browser may ask for is only the latest newer version, and what GitHub serves must match its manifest', async (t) => {
  await assert.rejects(github(t).u.stage('0.7.0', 'Owner', shown), /not the latest/)
  await assert.rejects(github(t).u.stage('../../etc', 'Owner', shown), /Not a version/)
  await assert.rejects(
    github(t, { identity: '0.6.0+aaaaaaaaaaaa' }).u.stage('0.6.0', 'Owner', shown),
    /not newer/,
  )
  await assert.rejects(
    github(t, { identity: '0.5.9' }).u.stage('0.6.0', 'Owner', shown),
    /cannot be upgraded/,
  )
  // Bytes that are not the manifest's digest are removed, with the staging folder, and nothing is requested.
  const bad = github(t, { archive: 'tampered' })
  await assert.rejects(bad.u.stage('0.6.0', 'Owner', shown), /does not match the digest in the manifest/)
  assert.equal(existsSync(join(bad.home, 'updates', 'staging', '0.6.0')), false)
  assert.equal(existsSync(join(bad.home, 'updates', 'inbox', '0.6.0.json')), false)
  // A download that lands anywhere but GitHub's own hosts is refused.
  const elsewhere = github(t, { host: 'evil.example' })
  await assert.rejects(elsewhere.u.stage('0.6.0', 'Owner', shown), /unexpected address/)
  assert.equal(readdirSync(join(elsewhere.home, 'updates', 'inbox')).length, 0)
})

test('each redirect hop is checked before it is asked, two stagings never overlap, and a dead worker does not hold the console busy', async (t) => {
  // A first hop that is not GitHub's, or a redirect to http, is never fetched.
  const hops: string[] = []
  const home = mkdtempSync(join(tmpdir(), 'op-hops-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const fetcher = (async (input: string | URL | Request) => {
    const url = String(input)
    hops.push(url)
    if (url.endsWith('/releases/latest'))
      return Response.json(release())
    return new Response(null, {
      status: 302,
      headers: { location: 'http://objects.githubusercontent.com/x' },
    })
  }) as typeof fetch
  const u = updates({
    home,
    fetch: fetcher,
    identity: () => '0.5.9+aaaaaaaaaaaa',
    outcome: join(home, 'o.json'),
    platform: 'linux',
    arch,
    trustKey: join(home, 'trust.pub'),
    rootUid: process.getuid!(),
  })
  writeFileSync(join(home, 'trust.pub'), publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o644 })
  // The redirect is met at the manifest, the first thing downloaded.
  await assert.rejects(u.stage('0.6.0', 'Owner', shown), /unexpected address/)
  assert.equal(
    hops.some((h) => h.startsWith('http://')),
    false,
  )
  // Two at once: the second is refused while the first is still working.
  const g = github(t)
  const first = g.u.stage('0.6.0', 'Owner', shown)
  await assert.rejects(g.u.stage('0.6.0', 'Owner', shown), /already waiting/)
  await first
  // An `installing` outcome from long ago is a worker that died.
  const stale = github(t)
  const old = new Date(Date.now() - 2 * 3600_000).toISOString()
  writeFileSync(
    join(stale.home, 'last-upgrade.json'),
    JSON.stringify({ state: 'installing', at: old }),
  )
  assert.equal((await stale.u.check()).busy, false)
  writeFileSync(
    join(stale.home, 'last-upgrade.json'),
    JSON.stringify({ state: 'installing', at: new Date().toISOString() }),
  )
  assert.equal((await stale.u.check()).busy, true)
})

test('a release published again under the same version is not the one the owner reviewed', async (t) => {
  const g = github(t)
  const seen = (await g.u.check()).latest!
  assert.deepEqual([seen.commit, seen.sha256], [commit, digest])
  await assert.rejects(
    g.u.stage('0.6.0', 'Owner', { ...shown, commit: 'c'.repeat(40) }),
    /published again/,
  )
  await assert.rejects(
    g.u.stage('0.6.0', 'Owner', { ...shown, sha256: 'd'.repeat(64) }),
    /published again/,
  )
  assert.equal(existsSync(join(g.home, 'updates', 'inbox', '0.6.0.json')), false)
})

test('the Updates routes are for the owner, and a checkout says it cannot upgrade', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-updates-route-')),
    api = service(dir)
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (url: string, payload: object, cookie = '') =>
    api.inject({ method: 'POST', url, payload, headers: { cookie } })
  const login = async (token: string) =>
    String((await post('/admin/login', { token })).headers['set-cookie']).split(';')[0]
  const owner = await login(readFileSync(join(dir, 'operator.token'), 'utf8'))
  const editor = await login(
    (await post('/admin/members', { role: 'editor', label: 'Ed' }, owner)).json().token,
  )
  assert.equal(
    (await api.inject({ url: '/admin/updates', headers: { cookie: editor } })).statusCode,
    403,
  )
  assert.equal((await api.inject({ url: '/admin/updates' })).statusCode, 401)
  assert.equal(
    (await post('/admin/updates/upgrade', { version: '0.6.0', commit, sha256: digest }, editor))
      .statusCode,
    403,
  )
})

test('a history entry that is not an outcome is left out, and the rest is shown', async (t) => {
  const g = github(t)
  assert.deepEqual((await g.u.check()).history, [])
  const kept = { state: 'rejected', code: 'digest', version: null, at: '2026-12-28T00:00:00Z' }
  writeFileSync(
    join(g.home, 'upgrade-history.json'),
    JSON.stringify([null, 7, 'x', {}, { state: 'installed', at: 5 }, kept]),
  )
  assert.deepEqual((await g.u.check()).history, [kept])
})

test('the previous version is what the installer last published for the release that runs', async (t) => {
  const g = github(t)
  const published = (value: unknown) => writeFileSync(join(g.home, 'activation.json'), JSON.stringify(value))
  assert.equal((await g.u.check()).previous, null)
  published({ previous: '0.5.8', running: '0.5.9' })
  assert.equal((await g.u.check()).previous, '0.5.8')
  // Activated since by an installer that publishes nothing, or not a version.
  published({ previous: '0.5.8', running: '0.5.7' })
  assert.equal((await g.u.check()).previous, null)
  published({ previous: '0.5.8; reboot', running: '0.5.9' })
  assert.equal((await g.u.check()).previous, null)
})

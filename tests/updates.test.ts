import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseRelease, updates } from '../server/updates.ts'
import { parseRequest } from '../deploy/upgrade-apply.ts'
import { service } from '../server/service.ts'

// A GitHub that is a function: the latest release, its assets, and where each is "served from".
const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
const commit = 'b'.repeat(40)
const body = 'archive-bytes-0.6.0'
const digest = createHash('sha256').update(body).digest('hex')
const shown = { commit, sha256: digest }
const release = (extra: Record<string, unknown> = {}, notes?: string) => ({
  tag_name: 'v0.6.0',
  html_url: 'https://github.com/rodriveracom/openpassword/releases/tag/v0.6.0',
  published_at: '2026-12-23T00:00:00Z',
  body:
    notes ??
    `Changes.\nRelease commit: ${commit}\nArchive digest (sha256, linux-${arch}): ${digest}\n`,
  assets: [
    {
      name: `openpassword-0.6.0-linux-${arch}.tar.gz`,
      browser_download_url: 'https://github.com/dl/archive',
      size: body.length,
    },
    {
      name: `openpassword-0.6.0-linux-${arch}.tar.gz.sig`,
      browser_download_url: 'https://github.com/dl/sig',
      size: 88,
    },
  ],
  ...extra,
})
function github(
  t: { after: (f: () => void) => void },
  options: { latest?: () => Response; host?: string; archive?: string; identity?: string } = {},
) {
  const home = mkdtempSync(join(tmpdir(), 'op-updates-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const asked: string[] = []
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
    return new Response('no', { status: 404 })
  }) as typeof fetch
  const u = updates({
    home,
    fetch: fetcher,
    identity: () => options.identity ?? '0.5.9+aaaaaaaaaaaa',
    outcome: join(home, 'last-upgrade.json'),
    platform: 'linux',
    arch,
  })
  return { home, u, asked }
}

test('the latest release is read from its notes, and only a complete, published one is installable', async (t) => {
  const g = github(t)
  const c = await g.u.check()
  assert.equal(c.running, '0.5.9')
  assert.equal(c.newer, true)
  assert.deepEqual(
    [c.latest?.version, c.latest?.signed, c.latest?.installable],
    ['0.6.0', true, true],
  )
  // Without the digest or the commit in the notes it is shown but cannot be installed.
  assert.equal(parseRelease(release({}, 'no digest here'), arch)?.sha256, null)
  assert.equal(parseRelease(release({}, 'no digest here'), arch)?.commit, null)
  // A draft, a prerelease, and a tag that is not a version are not releases to install.
  assert.equal(parseRelease(release({ draft: true }), arch), undefined)
  assert.equal(parseRelease(release({ prerelease: true }), arch), undefined)
  assert.equal(parseRelease(release({ tag_name: 'nightly' }), arch), undefined)
  // The digest for another architecture is not this one's.
  assert.equal(
    parseRelease(
      release({}, `Release commit: ${commit}\nArchive digest (sha256, linux-riscv): ${digest}`),
      arch,
    )?.sha256,
    null,
  )
  // The same version running is not an update.
  const same = github(t, { identity: '0.6.0+aaaaaaaaaaaa' })
  assert.equal((await same.u.check()).newer, false)
  // A checkout cannot be upgraded here.
  assert.equal((await github(t, { identity: '0.5.9' }).u.check()).updatable, false)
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

test('what the browser may ask for is only the latest newer version, and what GitHub serves must match its notes', async (t) => {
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
  await assert.rejects(
    github(t, { latest: () => Response.json(release({}, 'no digest')) }).u.stage(
      '0.6.0',
      'Owner',
      shown,
    ),
    /do not give the archive digest/,
  )
  // Bytes that are not the published digest are removed, with the staging folder, and nothing is requested.
  const bad = github(t, { archive: 'tampered' })
  await assert.rejects(bad.u.stage('0.6.0', 'Owner', shown), /does not match the digest/)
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
      return Response.json(
        release({
          assets: [
            {
              name: `openpassword-0.6.0-linux-${arch}.tar.gz`,
              browser_download_url: 'https://github.com/dl/archive',
              size: 3,
            },
          ],
        }),
      )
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
  })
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
  const { writeFileSync } = await import('node:fs')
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

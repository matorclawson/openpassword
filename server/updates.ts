// The broker's half of the console's Upgrade button: look at the latest GitHub release, and stage one. Everything here runs as
// the unprivileged broker. Staging means downloading the archive and its signature into the spool, checking the digest the
// release notes carry, and leaving a typed request for the root unit (deploy/upgrade-apply.ts), which checks it all again on a
// private copy before anything is installed. The browser names only a version; paths, URLs and digests never come from it.
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Refusal } from './refusal.ts'

export const repository = 'rodriveracom/openpassword'
const apiOrigin = 'https://api.github.com'
// Where GitHub serves a release asset from, after its redirects. Nothing else is downloaded from.
const downloadHosts = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'])
const semver = /^\d+\.\d+\.\d+$/
const archiveLimit = 2 * 1024 ** 3

export type Release = {
  version: string
  notes: string
  url: string
  published: string
  commit: string | null
  sha256: string | null
  archive: { name: string; url: string; size: number } | null
  signature: { name: string; url: string } | null
}

// The release notes carry `Release commit: <40 hex>` and `Archive digest (sha256, linux-<arch>): <64 hex>`.
export function parseRelease(json: unknown, arch: string): Release | undefined {
  const r = json as { tag_name?: unknown; body?: unknown; html_url?: unknown; published_at?: unknown; draft?: unknown; prerelease?: unknown; assets?: unknown }
  if (typeof r?.tag_name !== 'string' || r.draft === true || r.prerelease === true) return undefined
  const version = r.tag_name.replace(/^v/, '')
  if (!semver.test(version)) return undefined
  const notes = typeof r.body === 'string' ? r.body : ''
  const assets = (Array.isArray(r.assets) ? r.assets : []) as { name?: unknown; browser_download_url?: unknown; size?: unknown }[]
  const name = `openpassword-${version}-linux-${arch}.tar.gz`
  const find = (n: string) => assets.find((a) => a.name === n && typeof a.browser_download_url === 'string')
  const archive = find(name)
  const signature = find(name + '.sig')
  return {
    version,
    notes: notes.slice(0, 20000),
    url: typeof r.html_url === 'string' && r.html_url.startsWith('https://github.com/' + repository + '/') ? r.html_url : 'https://github.com/' + repository + '/releases',
    published: typeof r.published_at === 'string' ? r.published_at : '',
    commit: /^Release commit: ([a-f0-9]{40})\s*$/m.exec(notes)?.[1] ?? null,
    sha256: new RegExp('^Archive digest \\(sha256, linux-' + arch + '\\): ([a-f0-9]{64})\\s*$', 'm').exec(notes)?.[1] ?? null,
    archive: archive ? { name, url: String(archive.browser_download_url), size: Number(archive.size) || 0 } : null,
    signature: signature ? { name: name + '.sig', url: String(signature.browser_download_url) } : null,
  }
}

export const newer = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number))
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]
  return false
}

export function updates(options: {
  // The broker's state directory; the spool is `updates/` under it.
  home: string
  fetch: typeof fetch
  // `<version>+<12 of commit>` of an installed release; a bare version or nothing for a checkout.
  identity: () => string | undefined
  // Where the root unit leaves its outcome.
  outcome?: string
  now?: () => number
  // Where it runs, for tests: only a packaged Linux install can be upgraded from here.
  platform?: string
  arch?: string
}) {
  const spool = join(options.home, 'updates')
  const outcome = options.outcome ?? '/var/lib/openpassword-upgrade/last-upgrade.json'
  const platform = options.platform ?? process.platform
  const cpu = options.arch ?? process.arch
  const arch = cpu === 'arm64' ? 'arm64' : cpu === 'x64' ? 'x64' : ''
  const now = options.now ?? Date.now
  let cached: { at: number; release: Release | undefined; problem: string } | undefined
  const running = () => {
    const id = options.identity()
    return { version: id?.split('+')[0], installed: !!id?.includes('+') }
  }
  async function latest(fresh = false) {
    if (!fresh && cached && now() - cached.at < 10 * 60_000) return cached
    let release: Release | undefined
    let problem = ''
    try {
      const response = await options.fetch(`${apiOrigin}/repos/${repository}/releases/latest`, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'openpassword-console' },
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) problem = response.status === 403 || response.status === 429 ? 'GitHub is limiting requests; try again later' : 'GitHub answered ' + response.status
      else {
        release = parseRelease(await response.json(), arch)
        if (!release) problem = 'The latest release is not one this console can install'
      }
    } catch {
      problem = 'GitHub could not be reached from this server (an outbound address filter may block api.github.com)'
    }
    cached = { at: now(), release, problem }
    return cached
  }
  function last() {
    try {
      return JSON.parse(readFileSync(outcome, 'utf8')) as Record<string, unknown>
    } catch {
      return null
    }
  }
  const waiting = () => (existsSync(join(spool, 'inbox')) ? readdirSync(join(spool, 'inbox')).filter((f) => f.endsWith('.json')).length : 0)
  return {
    async check(fresh = false) {
      const run = running()
      const { release, problem } = await latest(fresh)
      const state = last()
      return {
        running: run.version ?? null,
        // Only a packaged install on Linux can be upgraded from here.
        updatable: run.installed && platform === 'linux' && !!arch,
        latest: release
          ? {
              version: release.version,
              notes: release.notes,
              url: release.url,
              published: release.published,
              signed: !!release.signature,
              installable: !!(release.archive && release.sha256 && release.commit),
            }
          : null,
        newer: !!(release && run.version && newer(release.version, run.version)),
        problem,
        last: state,
        busy: waiting() > 0 || state?.state === 'installing',
      }
    },
    // Stage the release the owner was shown. A version other than the latest one is refused.
    async stage(version: string, requestedBy: string) {
      const run = running()
      if (!run.installed || !run.version || !arch || platform !== 'linux') throw new Refusal(409, 'This installation cannot be upgraded from here')
      if (!semver.test(version)) throw new Refusal(422, 'Not a version')
      if (waiting() > 0 || last()?.state === 'installing') throw new Refusal(409, 'An upgrade is already waiting or running')
      const { release } = await latest(true)
      if (!release || release.version !== version) throw new Refusal(409, 'That is not the latest release any more. Reload and look again')
      if (!newer(version, run.version)) throw new Refusal(409, 'That version is not newer than the one running')
      if (!release.archive || !release.sha256 || !release.commit)
        throw new Refusal(409, 'The release notes do not give the archive digest and commit this console needs')
      if (release.archive.size > archiveLimit) throw new Refusal(409, 'The archive is larger than allowed')
      const folder = join(spool, 'staging', version)
      rmSync(folder, { recursive: true, force: true })
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      mkdirSync(join(spool, 'inbox'), { recursive: true, mode: 0o700 })
      const download = async (asset: { name: string; url: string }, limit: number) => {
        const response = await options.fetch(asset.url, { redirect: 'follow', signal: AbortSignal.timeout(20 * 60_000), headers: { 'user-agent': 'openpassword-console' } })
        if (!response.ok || !response.body) throw new Refusal(502, 'GitHub did not serve ' + asset.name)
        const host = new URL(response.url || asset.url).hostname
        if (!downloadHosts.has(host)) throw new Refusal(502, 'The download came from an unexpected address')
        const declared = Number(response.headers.get('content-length') ?? 0)
        if (declared > limit) throw new Refusal(502, asset.name + ' is larger than allowed')
        const hash = createHash('sha256')
        let size = 0
        const file = join(folder, asset.name)
        const counter = new Readable({ read() {} })
        const source = Readable.fromWeb(response.body as never)
        source.on('data', (chunk: Buffer) => {
          size += chunk.length
          hash.update(chunk)
          if (size > limit) source.destroy(new Refusal(502, asset.name + ' is larger than allowed'))
          else counter.push(chunk)
        })
        source.on('end', () => counter.push(null))
        source.on('error', (e) => counter.destroy(e))
        await pipeline(counter, createWriteStream(file, { mode: 0o600 }))
        return hash.digest('hex')
      }
      try {
        const digest = await download(release.archive, archiveLimit)
        if (digest !== release.sha256) throw new Refusal(502, 'The downloaded archive does not match the digest in the release notes')
        if (release.signature) await download(release.signature, 4096)
      } catch (e) {
        rmSync(folder, { recursive: true, force: true })
        throw e
      }
      const request = {
        schema: 'openpassword.upgrade-request/1',
        version,
        commit: release.commit,
        sha256: release.sha256,
        archive: `staging/${version}/${release.archive.name}`,
        signature: release.signature ? `staging/${version}/${release.signature.name}` : null,
        requested_by: requestedBy.replace(/[^A-Za-z0-9_.@ -]/g, '').slice(0, 100) || 'Owner',
        requested_at: new Date(now()).toISOString(),
      }
      const temp = join(spool, 'inbox', '.' + randomUUID())
      writeFileSync(temp, JSON.stringify(request), { mode: 0o600, flag: 'wx' })
      // The unit starts when the directory holds a file; the name it ends in is what it reads.
      renameSync(temp, join(spool, 'inbox', version + '.json'))
      cached = undefined
      return { queued: true, version }
    },
  }
}

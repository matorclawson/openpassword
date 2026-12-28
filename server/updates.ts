// The broker's half of the console's Upgrade button: look at the latest GitHub release, and stage one. Everything here runs as
// the unprivileged broker. Staging means downloading the archive and its signature into the spool, checking the digest the
// signed manifest carries, and leaving a typed request for the root unit (deploy/upgrade-apply.ts), which checks it all again on a
// private copy before anything is installed. The browser names only a version; paths, URLs and digests never come from it.
import { createHash, createPublicKey, randomUUID, type KeyObject } from 'node:crypto'
import {
  createWriteStream,
  existsSync,
  lstatSync,
  type Stats,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Refusal } from './refusal.ts'
import {
  atLeast,
  manifestFrom,
  manifestName,
  parseManifest,
  signedBy,
  type Platform,
} from './release-manifest.ts'

export const repository = 'rodriveracom/openpassword'
const apiOrigin = 'https://api.github.com'
// Where GitHub serves a release asset from, after its redirects. Nothing else is downloaded from.
const downloadHosts = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
])
const semver = /^\d+\.\d+\.\d+$/
const archiveLimit = 2 * 1024 ** 3

type Asset = { name: string; url: string; size: number }
export type Release = {
  version: string
  notes: string
  url: string
  published: string
  assets: Asset[]
}

export function parseRelease(json: unknown): Release | undefined {
  const r = json as {
    tag_name?: unknown
    body?: unknown
    html_url?: unknown
    published_at?: unknown
    draft?: unknown
    prerelease?: unknown
    assets?: unknown
  }
  if (typeof r?.tag_name !== 'string' || r.draft === true || r.prerelease === true) return undefined
  const version = r.tag_name.replace(/^v/, '')
  if (!semver.test(version)) return undefined
  const assets = (Array.isArray(r.assets) ? r.assets : []).flatMap((a) =>
    typeof a?.name === 'string' && typeof a.browser_download_url === 'string'
      ? [{ name: a.name, url: String(a.browser_download_url), size: Number(a.size) || 0 }]
      : [],
  )
  return {
    version,
    notes: typeof r.body === 'string' ? r.body.slice(0, 20000) : '',
    url:
      typeof r.html_url === 'string' &&
      r.html_url.startsWith('https://github.com/' + repository + '/')
        ? r.html_url
        : 'https://github.com/' + repository + '/releases',
    published: typeof r.published_at === 'string' ? r.published_at : '',
    assets,
  }
}

// What this server trusts a release by, judged as the root unit judges it (deploy/upgrade-apply.ts).
export type Trust = { key: KeyObject } | { unsigned: true } | { unavailable: string }
export function readTrust(keyPath: string, markerPath: string, rootUid = 0): Trust {
  const rootOwned = (s: Stats) =>
    s.isFile() && Number(s.uid) === rootUid && (Number(s.mode) & 0o022) === 0
  const missing = (e: unknown) => (e as { code?: string }).code === 'ENOENT'
  let found
  try {
    found = lstatSync(keyPath)
  } catch (e) {
    if (!missing(e)) return { unavailable: keyPath + ' cannot be inspected' }
    try {
      if (rootOwned(lstatSync(markerPath))) return { unsigned: true }
    } catch (error) {
      if (!missing(error)) return { unavailable: markerPath + ' cannot be inspected' }
    }
    return { unavailable: 'Update trust is not set up on this server: install the release key at ' + keyPath }
  }
  if (!rootOwned(found)) return { unavailable: keyPath + ' must be a file owned by root that only root can change' }
  try {
    const key = createPublicKey(readFileSync(keyPath))
    if (key.asymmetricKeyType !== 'ed25519') return { unavailable: keyPath + ' is not an Ed25519 public key' }
    return { key }
  } catch {
    return { unavailable: keyPath + ' cannot be read as a public key' }
  }
}

export type Manifested = { bytes: Buffer; signature: string } | { failed: string }
export type Admitted =
  | { commit: string; sha256: string; signed: boolean; archive: Asset; signature: Asset }
  | { blocked: string }

// Whether this server may install the release, and if so exactly which bytes. Nothing here comes from the notes.
export function admit(release: Release, manifest: Manifested | undefined, trust: Trust, arch: string): Admitted {
  if (!atLeast(release.version, manifestFrom))
    return { blocked: 'v' + release.version + ' predates signed manifests, so it cannot be installed from here' }
  if ('unavailable' in trust) return { blocked: trust.unavailable }
  if (!manifest) return { blocked: 'The release does not have both ' + manifestName + ' and ' + manifestName + '.sig' }
  if ('failed' in manifest) return { blocked: manifest.failed }
  if ('key' in trust && !signedBy(trust.key, manifest.bytes, manifest.signature))
    return { blocked: 'The manifest signature does not verify against the release key on this server' }
  let parsed
  try {
    parsed = parseManifest(manifest.bytes.toString('utf8'))
  } catch (e) {
    return { blocked: (e as Error).message }
  }
  if (parsed.version !== release.version)
    return { blocked: 'The manifest is for v' + parsed.version + ', not for this release' }
  const entry = parsed.artifacts[('linux-' + arch) as Platform]
  if (!entry) return { blocked: 'The release has no build for linux-' + arch }
  const archive = release.assets.find((a) => a.name === entry.file)
  const signature = release.assets.find((a) => a.name === entry.sig_file)
  if (!archive || !signature) return { blocked: 'The release lacks a file its manifest names for linux-' + arch }
  return { commit: parsed.commit, sha256: entry.sha256, signed: 'key' in trust, archive, signature }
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
  // The release key and the unsigned opt-in the root unit reads, and their owner, for tests.
  trustKey?: string
  unsignedMarker?: string
  rootUid?: number
}) {
  const spool = join(options.home, 'updates')
  const outcome = options.outcome ?? '/var/lib/openpassword-upgrade/last-upgrade.json'
  const platform = options.platform ?? process.platform
  const cpu = options.arch ?? process.arch
  const arch = cpu === 'arm64' ? 'arm64' : cpu === 'x64' ? 'x64' : ''
  const now = options.now ?? Date.now
  // One staging at a time in this process: the folder of a version is removed and made again, so two must not overlap.
  let staging = false
  let cached:
    | { at: number; release: Release | undefined; manifest: Manifested | undefined; problem: string }
    | undefined
  const trust = () =>
    readTrust(
      options.trustKey ?? '/etc/openpassword/release-trust.pub',
      options.unsignedMarker ?? '/etc/openpassword/release-trust.unsigned-ok',
      options.rootUid,
    )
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
      if (!response.ok)
        problem =
          response.status === 403 || response.status === 429
            ? 'GitHub is limiting requests; try again later'
            : 'GitHub answered ' + response.status
      else {
        release = parseRelease(await response.json())
        if (!release) problem = 'GitHub answered, but not with a release this console can read'
      }
    } catch {
      problem =
        'GitHub could not be reached from this server (an outbound address filter may block api.github.com)'
    }
    cached = { at: now(), release, manifest: release && (await readManifest(release)), problem }
    return cached
  }
  // Redirects are followed one at a time, and each address is checked before it is asked: https, and GitHub's own hosts.
  async function open(first: string, timeout = 20 * 60_000) {
    let url = first
    for (let hops = 0; hops < 5; hops++) {
      let target: URL
      try {
        target = new URL(url)
      } catch {
        throw new Refusal(502, 'The download address is not valid')
      }
      if (target.protocol !== 'https:' || !downloadHosts.has(target.hostname))
        throw new Refusal(502, 'The download came from an unexpected address')
      const response = await options.fetch(target.href, {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeout),
        headers: { 'user-agent': 'openpassword-console' },
      })
      if (response.status >= 300 && response.status < 400) {
        const next = response.headers.get('location')
        if (!next) throw new Refusal(502, 'GitHub sent a redirect with nowhere to go')
        await response.body?.cancel().catch(() => {})
        url = new URL(next, target).href
        continue
      }
      return response
    }
    throw new Refusal(502, 'Too many redirects')
  }
  // A small asset read into memory, refused as soon as it is longer than it may be.
  async function small(asset: Asset, limit: number) {
    const response = await open(asset.url, 10_000)
    if (!response.ok || !response.body) throw new Refusal(502, 'GitHub did not serve ' + asset.name)
    const parts: Uint8Array[] = []
    let size = 0
    for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += part.length
      if (size > limit) throw new Refusal(502, asset.name + ' is larger than allowed')
      parts.push(part)
    }
    return Buffer.concat(parts)
  }
  // Absent is what the release's own list says. A file that is listed and cannot be had is an error of the release.
  async function readManifest(release: Release): Promise<Manifested | undefined> {
    const file = release.assets.find((a) => a.name === manifestName)
    const signature = release.assets.find((a) => a.name === manifestName + '.sig')
    if (!file || !signature || !atLeast(release.version, manifestFrom)) return undefined
    try {
      return { bytes: await small(file, 65536), signature: (await small(signature, 4096)).toString('utf8') }
    } catch (e) {
      return { failed: e instanceof Refusal ? e.message : 'The manifest could not be downloaded' }
    }
  }
  function last() {
    try {
      return JSON.parse(readFileSync(outcome, 'utf8')) as Record<string, unknown>
    } catch {
      return null
    }
  }
  // Beside the last outcome, written by the same root unit. Absent until a release that keeps it has upgraded once.
  function history() {
    try {
      const read = JSON.parse(readFileSync(join(dirname(outcome), 'upgrade-history.json'), 'utf8'))
      // Only entries the page can show: one that is not an outcome is skipped, so it cannot take the page down.
      const shown = (o: unknown): o is Record<string, unknown> =>
        !!o && typeof o === 'object' && typeof (o as { state?: unknown }).state === 'string' &&
        ['version', 'from', 'code', 'message', 'at'].every((k) => ['string', 'undefined'].includes(typeof (o as Record<string, unknown>)[k]) || (o as Record<string, unknown>)[k] === null)
      return Array.isArray(read) ? read.filter(shown).slice(0, 20) : []
    } catch {
      return []
    }
  }
  // The release the host's `--rollback` returns to, as the installer last published it. Said only while the release it
  // was published with is the one running: an activation by an older installer leaves the file behind.
  function previous(running: string | undefined) {
    try {
      const read = JSON.parse(readFileSync(join(dirname(outcome), 'activation.json'), 'utf8'))
      return read.running === running && typeof read.previous === 'string' && semver.test(read.previous) ? (read.previous as string) : null
    } catch {
      return null
    }
  }
  // An outcome of `installing` older than the installer's own time limit is a worker that died, not one still at work.
  const installing = (state: Record<string, unknown> | null) =>
    state?.state === 'installing' &&
    !(typeof state.at === 'string' && now() - Date.parse(state.at) > 45 * 60_000)
  const waiting = () =>
    existsSync(join(spool, 'inbox'))
      ? readdirSync(join(spool, 'inbox')).filter((f) => f.endsWith('.json')).length
      : 0
  return {
    async check(fresh = false) {
      const run = running()
      const { release, manifest, problem } = await latest(fresh)
      const state = last()
      const isNewer = !!(release && run.version && newer(release.version, run.version))
      const admitted = release && isNewer ? admit(release, manifest, trust(), arch) : undefined
      const ready = admitted && !('blocked' in admitted) ? admitted : undefined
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
              signed: !!ready?.signed,
              installable: !!ready,
              blocked: admitted && 'blocked' in admitted ? admitted.blocked : null,
              // What an upgrade request has to name back: a release can be republished under the same version.
              commit: ready?.commit ?? null,
              sha256: ready?.sha256 ?? null,
            }
          : null,
        newer: isNewer,
        problem,
        last: state,
        history: history(),
        previous: previous(run.version),
        busy: staging || waiting() > 0 || installing(state),
      }
    },
    // Stage the release the owner was shown. A version other than the latest one is refused.
    async stage(version: string, requestedBy: string, shown: { commit: string; sha256: string }) {
      const run = running()
      if (!run.installed || !run.version || !arch || platform !== 'linux')
        throw new Refusal(409, 'This installation cannot be upgraded from here')
      if (!semver.test(version)) throw new Refusal(422, 'Not a version')
      if (staging || waiting() > 0 || installing(last()))
        throw new Refusal(409, 'An upgrade is already waiting or running')
      staging = true
      try {
        const { release, manifest } = await latest(true)
        if (!release || release.version !== version)
          throw new Refusal(409, 'That is not the latest release any more. Reload and look again')
        if (!newer(version, run.version))
          throw new Refusal(409, 'That version is not newer than the one running')
        // Read again now: the key or the opt-in may have changed since the page was shown.
        const admitted = admit(release, manifest, trust(), arch)
        if ('blocked' in admitted) throw new Refusal(409, admitted.blocked)
        if (admitted.commit !== shown.commit || admitted.sha256 !== shown.sha256)
          throw new Refusal(
            409,
            'The release was published again since you looked. Reload and review it',
          )
        if (admitted.archive.size > archiveLimit)
          throw new Refusal(409, 'The archive is larger than allowed')
        const folder = join(spool, 'staging', version)
        rmSync(folder, { recursive: true, force: true })
        mkdirSync(folder, { recursive: true, mode: 0o700 })
        mkdirSync(join(spool, 'inbox'), { recursive: true, mode: 0o700 })
        const download = async (asset: { name: string; url: string }, limit: number) => {
          const response = await open(asset.url)
          if (!response.ok || !response.body)
            throw new Refusal(502, 'GitHub did not serve ' + asset.name)
          const declared = Number(response.headers.get('content-length') ?? 0)
          if (declared > limit) throw new Refusal(502, asset.name + ' is larger than allowed')
          const hash = createHash('sha256')
          let size = 0
          const file = join(folder, asset.name)
          // One pipeline from the network to the file: a slow disk slows the download, and nothing queues in memory.
          const count = new Transform({
            transform(chunk: Buffer, _encoding, done) {
              size += chunk.length
              if (size > limit)
                return done(new Refusal(502, asset.name + ' is larger than allowed'))
              hash.update(chunk)
              done(null, chunk)
            },
          })
          await pipeline(
            Readable.fromWeb(response.body as never),
            count,
            createWriteStream(file, { mode: 0o600 }),
          )
          return hash.digest('hex')
        }
        try {
          const digest = await download(admitted.archive, archiveLimit)
          if (digest !== admitted.sha256)
            throw new Refusal(502, 'The downloaded archive does not match the digest in the manifest')
          await download(admitted.signature, 4096)
        } catch (e) {
          rmSync(folder, { recursive: true, force: true })
          throw e
        }
        const request = {
          schema: 'openpassword.upgrade-request/1',
          version,
          commit: admitted.commit,
          sha256: admitted.sha256,
          archive: `staging/${version}/${admitted.archive.name}`,
          signature: `staging/${version}/${admitted.signature.name}`,
          requested_by: requestedBy.replace(/[^A-Za-z0-9_.@ -]/g, '').slice(0, 100) || 'Owner',
          requested_at: new Date(now()).toISOString(),
        }
        const temp = join(spool, 'inbox', '.' + randomUUID())
        writeFileSync(temp, JSON.stringify(request), { mode: 0o600, flag: 'wx' })
        // The unit starts when the directory holds a file; the name it ends in is what it reads.
        renameSync(temp, join(spool, 'inbox', version + '.json'))
        cached = undefined
        return { queued: true, version }
      } finally {
        staging = false
      }
    },
  }
}

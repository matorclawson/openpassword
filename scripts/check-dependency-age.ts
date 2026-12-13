// Gate operator on the build host; no sudo. Check the locked transitive graph before installing it.
import { readFileSync } from 'node:fs'
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
const packages = new Map<string, Set<string>>()
for (const [path, entry] of Object.entries(lock.packages) as [
  string,
  {
    link?: boolean
    inBundle?: boolean
    version?: string
    resolved?: string
    integrity?: string
    name?: string
  },
][]) {
  if (!path.includes('node_modules/')) continue
  if (entry.link) {
    if (
      !entry.resolved ||
      !/^packages\/[a-z]+$/.test(entry.resolved) ||
      lock.packages[entry.resolved]?.name !== path.slice('node_modules/'.length)
    )
      throw Error('Unknown workspace link ' + path)
    continue
  }
  if (entry.inBundle && !path.includes('/node_modules/'))
    throw Error('Missing registry parent: ' + path)
  const name = entry.name || path.split('node_modules/').at(-1)!
  if (
    !entry.version ||
    (!entry.inBundle &&
      (!entry.resolved?.startsWith('https://registry.npmjs.org/') ||
        !entry.integrity?.startsWith('sha512-')))
  )
    throw Error('Unverified registry dependency: ' + name)
  if (!packages.has(name)) packages.set(name, new Set())
  packages.get(name)!.add(entry.version)
}
const work = [...packages],
  cutoff = Date.now() - 14 * 86400000,
  failures: string[] = []
async function worker() {
  for (let job = work.pop(); job; job = work.pop()) {
    const [name, versions] = job
    try {
      const response = await fetch('https://registry.npmjs.org/' + encodeURIComponent(name), {
        redirect: 'error',
        signal: AbortSignal.timeout(20000),
      })
      if (!response.ok) throw Error()
      const meta = await response.json()
      for (const version of versions) {
        const published = Date.parse(meta.time?.[version])
        if (!Number.isFinite(published) || published > cutoff)
          failures.push(name + '@' + version + ' ' + (meta.time?.[version] ?? 'unknown date'))
      }
    } catch {
      failures.push(name + ' registry metadata unavailable')
    }
  }
}
await Promise.all(Array.from({ length: 8 }, worker))
if (failures.length) throw Error('Dependency age gate refused:\n' + failures.sort().join('\n'))
console.log('Verified minimum age for ' + packages.size + ' registry packages')

// Third-party Go modules pinned for the Ephemeral engine. The engine itself is our own library,
// pinned by exact version in the same file.
const own = ['github.com/rodriveracom/ephemeral']
const modules = [
  ...readFileSync('engines/go.mod', 'utf8').matchAll(
    /^(?:require)?[ \t]+([a-z0-9./_-]+) (v[0-9A-Za-z.+-]+)(?: \/\/ indirect)?$/gm,
  ),
].filter(([, name]) => !own.includes(name))
if (!modules.length) throw Error('Unrecognized Go dependency list')
for (const [, name, version] of modules) {
  const response = await fetch(
    'https://proxy.golang.org/' + name + '/@v/' + encodeURIComponent(version) + '.info',
    { redirect: 'error', signal: AbortSignal.timeout(20000) },
  )
  if (!response.ok) throw Error('Missing publication metadata for ' + name)
  const metadata = await response.json(),
    published = Date.parse(metadata.Time)
  if (metadata.Version !== version || !Number.isFinite(published) || published > cutoff)
    throw Error('Dependency age gate refused ' + name + '@' + version)
}
console.log('Verified minimum age for ' + modules.length + ' pinned third-party Go modules')

// Third-party crates of the Dostoevsky gateway: every registry package in the lock file of the pinned commit.
const rev = /^DOSTOEVSKY_REV=([0-9a-f]{40})$/m.exec(
  readFileSync('scripts/build-engines.sh', 'utf8'),
)?.[1]
if (!rev) throw Error('Unrecognized Dostoevsky pin')
const cargo = await fetch(
  'https://raw.githubusercontent.com/rodriveracom/dostoevsky/' + rev + '/rust/Cargo.lock',
  { redirect: 'error', signal: AbortSignal.timeout(20000) },
)
if (!cargo.ok) throw Error('Missing the gateway lock file')
const crates = (await cargo.text())
  .split('[[package]]')
  .filter((block) => /^source = /m.test(block))
  .map((block) => {
    const name = /^name = "([A-Za-z0-9_-]+)"$/m.exec(block)?.[1]
    const version = /^version = "([0-9A-Za-z.+-]+)"$/m.exec(block)?.[1]
    if (!name || !version || !/^source = "registry\+[^"]*crates\.io-index"$/m.test(block))
      throw Error('Unverified crate dependency: ' + name)
    return [name, version]
  })
if (!crates.length) throw Error('Unrecognized crate dependency list')
for (const [name, version] of crates) {
  const response = await fetch('https://crates.io/api/v1/crates/' + name + '/' + version, {
    headers: { 'user-agent': 'openpassword-dependency-age' },
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  })
  if (!response.ok) throw Error('Missing publication metadata for ' + name)
  const published = Date.parse((await response.json()).version?.created_at)
  if (!Number.isFinite(published) || published > cutoff)
    throw Error('Dependency age gate refused ' + name + '@' + version)
}
console.log('Verified minimum age for ' + crates.length + ' pinned third-party crates')

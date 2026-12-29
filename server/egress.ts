import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { request } from 'node:https'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
// Where a stored-key call may connect. The key goes to the address the broker itself resolved and checked, so a name
// that resolves inside the broker's network is refused, whatever the owner's policy says, unless the operator listed
// that exact host when the broker started.
export type Lookup = (hostname: string) => Promise<{ address: string; family: number }[]>
// Ranges from the IANA IPv4 and IPv6 Special-Purpose Address Registries (and multicast), none of which a stored key is
// sent to. Kept in step with those registries; IPv4-mapped and IPv4-compatible forms are checked as IPv4 below.
const v4 = new BlockList(),
  v6 = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  v4.addSubnet(net, bits, 'ipv4')
for (const [net, bits] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:2::', 48],
  ['2001:10::', 28],
  ['2001:20::', 28],
  ['2001:db8::', 32],
  // 6to4 carries an IPv4 address that could be any of the above, so the whole range is refused.
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const)
  v6.addSubnet(net, bits, 'ipv6')
// The eight 16-bit groups of an IPv6 address, with a trailing dotted IPv4 part folded in.
function groups(address: string): number[] | null {
  let s = address.toLowerCase().split('%')[0]
  const dotted = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s)
  if (dotted) {
    const p = dotted.slice(1).map(Number)
    s = s.slice(0, -dotted[0].length) + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16)
  }
  const parts = s.split('::')
  if (parts.length > 2) return null
  const head = parts[0] ? parts[0].split(':') : [],
    tail = parts.length === 2 && parts[1] ? parts[1].split(':') : [],
    fill = parts.length === 2 ? 8 - head.length - tail.length : 0
  if (fill < 0) return null
  const all = [...head, ...Array<string>(fill).fill('0'), ...tail].map((x) =>
    /^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : -1,
  )
  return all.length === 8 && all.every((x) => x >= 0) ? all : null
}
// Brackets and an IPv6 zone ('%eth0') are dropped first: the zone names an interface, not a different address.
const normal = (address: string) =>
  address
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
    .toLowerCase()
// The IPv6 forms that carry an IPv4 address: mapped ::ffff:a.b.c.d, translated ::ffff:0:a.b.c.d, compatible ::a.b.c.d.
const carriesIpv4 = (g: number[]) =>
  g.slice(0, 4).every((x) => x === 0) &&
  ((g[4] === 0 && (g[5] === 0xffff || (g[5] === 0 && g[6] !== 0))) || (g[4] === 0xffff && g[5] === 0))
// True when an address is not a public one: loopback, private, shared, link-local, unspecified, multicast or reserved,
// in IPv4, IPv6 or an IPv6 form that carries an IPv4 address (mapped or compatible).
export function privateAddress(raw: string): boolean {
  const address = normal(raw),
    family = isIP(address)
  if (family === 4) return v4.check(address, 'ipv4')
  if (family !== 6) return true
  const g = groups(address)
  if (!g) return true
  if (carriesIpv4(g)) {
    const inner = [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join('.')
    return v4.check(inner, 'ipv4')
  }
  return v6.check(address, 'ipv6')
}
// OPENPASSWORD_SECRET_CALL_PRIVATE_HOSTS: exact host names (or IP literals), comma-separated, that a stored-key call may
// reach at a private address. Read once when the broker starts; owners and agents cannot change it.
export function privateHosts(value: string | undefined) {
  const list = (value ?? '')
    .split(',')
    .map((x) => normal(x.trim()))
    .filter(Boolean)
  for (const host of list)
    if (!/^[a-z0-9.:-]{1,253}$/.test(host) || host.includes('*'))
      throw Error('OPENPASSWORD_SECRET_CALL_PRIVATE_HOSTS must list exact host names, comma-separated')
  return new Set(list)
}
export class DestinationRefused extends Error {}
const unspecified = (a: string) => a === '0.0.0.0' || a === '::'
const loopback = (a: string) => (isIP(a) === 4 ? a.startsWith('127.') : a === '::1')
// One spelling per address: an IPv4-mapped IPv6 address as its IPv4 form, any other IPv6 address fully expanded.
function plain(raw: string) {
  const address = normal(raw)
  if (isIP(address) !== 6) return address
  const g = groups(address)
  if (!g) return address
  if (carriesIpv4(g))
    return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join('.')
  return g.every((x) => x === 0) ? '::' : g.join(':') === '0:0:0:0:0:0:0:1' ? '::1' : g.map((x) => x.toString(16)).join(':')
}
// Whether an address reaches this broker: one it listens on, or, when it listens on every address, any address of this
// machine (loopback included).
export function ownAddress(raw: string, own: string[]): boolean {
  const address = plain(raw),
    mine = own.map(plain)
  if (mine.includes(address)) return true
  if (!mine.some(unspecified)) return false
  if (loopback(address) || unspecified(address)) return true
  return Object.values(networkInterfaces())
    .flatMap((list) => list ?? [])
    .some((i) => plain(i.address) === address)
}
// Resolves the host once, refuses it if any address it gives is not public (or is the broker's own), and returns the
// one address the connection will use.
export async function vetDestination(
  hostname: string,
  lookup: Lookup,
  allowed: Set<string>,
  own: string[],
): Promise<{ address: string; family: number }> {
  const host = normal(hostname),
    literal = isIP(host)
  let found: { address: string; family: number }[]
  try {
    found = literal ? [{ address: host, family: literal }] : await lookup(host)
  } catch {
    throw new DestinationRefused('no address')
  }
  if (!found.length) throw new DestinationRefused('no address')
  // The broker's own addresses are refused for every host: the operator's list admits private addresses, never these.
  if (found.some((a) => ownAddress(a.address, own))) throw new DestinationRefused('destination refused')
  if (!allowed.has(host) && found.some((a) => privateAddress(a.address)))
    throw new DestinationRefused('destination refused')
  const chosen = found[0]
  if (![4, 6].includes(chosen.family) || isIP(normal(chosen.address)) !== chosen.family)
    throw new DestinationRefused('no address')
  return { address: normal(chosen.address), family: chosen.family }
}
// An HTTPS fetch that connects only to the address given, while the TLS name and certificate check stay those of the
// URL's host. It never follows a redirect.
export function pinnedFetch(target: { address: string; family: number }): typeof fetch {
  const pinned: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.protocol !== 'https:') throw Error('HTTPS only')
    const host = normal(url.hostname)
    const body = init?.body == null ? undefined : Buffer.from(await new Response(init.body).arrayBuffer())
    return new Promise<Response>((resolve, reject) => {
      const req = request(
        {
          host,
          port: url.port ? Number(url.port) : 443,
          path: url.pathname + url.search,
          method: init?.method ?? 'GET',
          // The length is stated: Node frames no body of its own for methods such as DELETE.
          headers: { ...Object.fromEntries(new Headers(init?.headers)), ...(body ? { 'content-length': String(body.length) } : {}) },
          servername: isIP(host) ? undefined : host,
          agent: false,
          signal: init?.signal ?? undefined,
          lookup: (_name, options, done) =>
            options.all
              ? done(null, [{ address: target.address, family: target.family }])
              : done(null, target.address, target.family),
        },
        (res) => {
          const headers = new Headers()
          for (const [name, value] of Object.entries(res.headers))
            for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value])
              headers.append(name, v)
          const status = res.statusCode ?? 0
          if (status < 200 || status > 599) {
            res.destroy()
            return reject(Error('Unexpected status'))
          }
          const empty = [101, 204, 205, 304].includes(status)
          if (empty) res.resume()
          resolve(
            new Response(
              empty ? null : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>),
              { status, headers },
            ),
          )
        },
      )
      req.on('error', reject)
      req.end(body)
    })
  }
  return pinned
}
export const sha256 = (v: string | Buffer) => createHash('sha256').update(v).digest('hex')

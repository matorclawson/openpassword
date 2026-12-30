// A loopback door for a program that cannot sign: an unmodified OpenAI SDK points its base address here, and the proxy
// sends each model request on with one grant profile's access token and a fresh proof from the host's signing bridge.
// One process serves one profile, to callers that present the key it wrote for them: a loopback address is open to
// every account on the machine, so reaching it is not enough. Nothing the caller sends chooses the grant, and no key,
// body or token is ever printed.
import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { isIP } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hostProof } from '@openpassword/client/host-proof'

// The largest request the broker takes on the routes below.
const largest = 1048576
const routes: Record<string, string> = {
  '/v1/chat/completions': 'POST',
  '/v1/messages': 'POST',
  '/v1/embeddings': 'POST',
  '/v1/models': 'GET',
}

export function refuse(response: ServerResponse, status: number, message: string) {
  response
    .writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    .end(JSON.stringify({ error: { message, type: 'openpassword_proxy' } }))
}
// The whole body, or nothing when it is too large. What is over the limit is read and dropped, so the answer arrives.
export function receive(request: IncomingMessage, limit = largest) {
  return new Promise<Buffer | undefined>((resolve, reject) => {
    const parts: Buffer[] = []
    let size = 0
    request.on('data', (part: Buffer) => {
      size += part.length
      if (size <= limit) parts.push(part)
    })
    request.on('end', () => resolve(size > limit ? undefined : Buffer.concat(parts)))
    request.on('error', reject)
  })
}
// A host proof covers a JSON body as the broker reads it: parsed, then written out again. The bytes sent are the
// caller's own.
function signedForm(body: Buffer) {
  const text = body.toString()
  return JSON.stringify(JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text))
}

const digest = (value: string) => createHash('sha256').update(value).digest()

// Where the proxy listens. By default only 127.0.0.1, addressed by its loopback names. A program in a container cannot
// reach the host's loopback, so the operator may name one other address to listen on and the names the container will
// call it by. The address must be a private or loopback one, never "every address", so a mistake cannot publish the
// proxy to a network it was not meant for; the key is still required on every request.
export type Listening = { port: number; bind: string; names: string[] }
const privateV4 = (a: number[]) =>
  a[0] === 10 ||
  a[0] === 127 ||
  (a[0] === 172 && a[1] >= 16 && a[1] <= 31) ||
  (a[0] === 192 && a[1] === 168) ||
  (a[0] === 169 && a[1] === 254) ||
  (a[0] === 100 && a[1] >= 64 && a[1] <= 127)
export function proxyListening(args: string[]): Listening {
  const usage = 'Usage: openpassword host proxy [PORT] [--bind PRIVATE_ADDRESS] [--host-name NAME]...'
  let portText: string | undefined
  let bind = '127.0.0.1'
  const names: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--bind' || arg === '--host-name') {
      const value = args[++i]
      if (value === undefined) throw Error(usage)
      if (arg === '--bind') bind = value
      else if (/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(value)) names.push(value)
      else throw Error('--host-name must be a lower-case host name such as host.docker.internal')
    } else if (portText === undefined && /^\d{1,5}$/.test(arg)) portText = arg
    else throw Error(usage)
  }
  const port = Number(portText ?? 0)
  if (port > 65535) throw Error(usage)
  if (bind.includes('%')) throw Error('--bind does not take an interface-scoped address; use the address of the network itself')
  const family = isIP(bind)
  if (family === 0) throw Error('--bind must be an IP address')
  // The spelling a URL client sends in its Host header: lower case and compressed, whatever was typed here.
  const canonical = family === 6 ? new URL('http://[' + bind + ']').hostname.slice(1, -1) : bind
  if (family === 4) {
    if (canonical === '0.0.0.0' || !privateV4(canonical.split('.').map(Number)))
      throw Error('--bind must be a loopback or private address, not ' + bind)
  } else if (!/^(::1|f[cd][0-9a-f]{2}:.*)$/.test(canonical)) {
    throw Error('--bind must be a loopback or private address, not ' + bind)
  }
  bind = canonical
  if (names.length && bind === '127.0.0.1' && !args.includes('--bind'))
    throw Error('--host-name needs --bind: the proxy listens on loopback only until it is told another address')
  return { port, bind, names }
}

// Writes this run's key where its callers will read it, and returns the function that takes it away again.
// Another address on the same port is another listener, so it gets a file of its own; the default loopback keeps the name
// earlier versions gave it. A file named by the operator may be shared by several proxies: one that a live proxy holds is
// never replaced.
export function publishProxyKey(input: {
  dir: string
  named: string
  listening: Listening
  key: string
  bound: number
  explicit?: string
}) {
  const { dir, named, listening, key, bound, explicit } = input
  const where =
    listening.bind === '127.0.0.1' ? '' : createHash('sha256').update(listening.bind).digest('hex').slice(0, 8) + '-'
  const keyFile = explicit || join(dir, 'proxy-' + named + '-' + where + bound + '.key')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // A key file named by the operator may be shared by several proxies, so the proxy that publishes it holds an exclusive
  // database lock beside it for as long as it runs. The system grants that lock to one process at a time and releases it
  // however the process ends, so two simultaneous starts cannot both win and a crashed proxy leaves nothing stale.
  let lock: DatabaseSync | undefined
  if (explicit) {
    try {
      lock = new DatabaseSync(keyFile + '.lock')
      lock.exec('BEGIN EXCLUSIVE')
    } catch {
      lock?.close()
      throw Error('Another running proxy holds ' + keyFile + '. Give this one its own key file')
    }
  }
  try {
    rmSync(keyFile, { force: true })
    writeFileSync(keyFile, key + '\n', { mode: 0o600, flag: 'wx' })
  } catch (error) {
    lock?.close()
    throw error
  }
  console.error('API key for this proxy is in ' + keyFile)
  // On the way out, only a file that still holds this run's key is removed, and then the lock is let go.
  return () => {
    try {
      if (readFileSync(keyFile, 'utf8') === key + '\n') rmSync(keyFile)
    } catch {
      // Already gone, or no longer readable: there is nothing of this run's to remove.
    }
    // Letting go twice is harmless.
    try {
      lock?.close()
    } catch {
      // Already closed.
    }
    lock = undefined
  }
}

export function serveProxy(
  origin: string,
  listening: Listening,
  key: string,
  publish: (bound: number) => () => void,
  access: () => Promise<string>,
) {
  async function forward(request: IncomingMessage, response: ServerResponse) {
    const path = String(request.url),
      method = String(request.method)
    if (!Object.hasOwn(routes, path) || routes[path] !== method)
      return refuse(response, 404, 'This proxy serves chat completions, messages, embeddings and the model list')
    let body: Buffer | undefined,
      signed = ''
    if (method === 'POST') {
      body = await receive(request)
      if (!body) return refuse(response, 413, 'The request is larger than 1 MiB')
      try {
        signed = signedForm(body)
      } catch {
        return refuse(response, 400, 'The request body must be JSON')
      }
    }
    let token: string
    try {
      token = await access()
    } catch (error) {
      const { status } = error as { status?: number }
      return status === 401 || status === 403
        ? refuse(response, 401, 'This agent access is no longer available')
        : refuse(response, 502, 'This agent access could not be renewed')
    }
    const gone = new AbortController()
    response.once('close', () => gone.abort())
    const authorization = 'Bearer ' + token
    const key = request.headers['idempotency-key']
    // Only these headers go on: whatever credentials or OpenPassword headers the caller sent stay here.
    const answer = await fetch(origin + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.any([gone.signal, AbortSignal.timeout(180000)]),
      headers: {
        ...(await hostProof(origin, method, path, authorization, signed)),
        Authorization: authorization,
        'OpenPassword-Protocol-Version': '1',
        'Accept-Encoding': 'identity',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(typeof key === 'string' ? { 'Idempotency-Key': key } : {}),
      },
      body: body ? new Uint8Array(body) : undefined,
    })
    const type = answer.headers.get('content-type'),
      wait = answer.headers.get('retry-after')
    response.writeHead(answer.status, {
      'Cache-Control': 'no-store',
      ...(type ? { 'Content-Type': type } : {}),
      ...(wait ? { 'Retry-After': wait } : {}),
    })
    const reader = answer.body?.getReader()
    // Each part goes on as it arrives, so that a streamed reply streams.
    while (reader) {
      const part = await reader.read()
      if (part.done) break
      if (!response.write(part.value)) await once(response, 'drain', { signal: gone.signal })
    }
    response.end()
  }
  listenLocal(listening, key, publish, forward, '/v1')
}

// The loopback listener of either proxy. A request reaches `forward` only when it names this address, comes from no web
// page and carries this run's key.
export function listenLocal(
  listening: Listening,
  key: string,
  publish: (bound: number) => () => void,
  forward: (request: IncomingMessage, response: ServerResponse) => Promise<unknown>,
  under: string,
) {
  const expected = digest('Bearer ' + key)
  let own: string[] = []
  async function admit(request: IncomingMessage, response: ServerResponse) {
    // Only this address by its loopback names: a name made to resolve here is turned away.
    if (!own.includes(String(request.headers.host)))
      return refuse(response, 403, 'Address this proxy by the address or host name it was started with')
    // A browser names the page it acts for. Nothing here is for a web page.
    if (request.headers.origin !== undefined)
      return refuse(response, 403, 'This proxy does not serve web pages')
    // An OpenAI client gives the key as a bearer token; an Anthropic one as x-api-key. Either is this proxy's own key.
    const given =
      request.headers.authorization ??
      (typeof request.headers['x-api-key'] === 'string' ? 'Bearer ' + request.headers['x-api-key'] : undefined)
    if (!timingSafeEqual(digest(String(given)), expected))
      return refuse(response, 401, 'Give this proxy’s key as the API key')
    await forward(request, response)
  }
  const server = createServer((request, response) => {
    admit(request, response).catch(() => {
      // A reply that has begun is cut, so that it cannot pass for a whole one.
      if (response.headersSent) response.destroy()
      else refuse(response, 502, 'The broker or the host bridge could not be reached')
    })
  })
  server.on('error', () => {
    console.error('The proxy could not listen on that port')
    process.exitCode = 1
  })
  let withdraw = () => {}
  server.listen(listening.port, listening.bind, () => {
    const bound = (server.address() as AddressInfo).port
    const host = (name: string) => (name.includes(':') ? '[' + name + ']' : name) + ':' + bound
    own = [
      host(listening.bind),
      ...(listening.bind === '127.0.0.1' ? ['localhost:' + bound] : []),
      ...listening.names.map(host),
    ]
    try {
      withdraw = publish(bound)
    } catch (error) {
      const held = (error as Error).message.startsWith('Another running proxy')
      console.error(held ? (error as Error).message : 'The proxy could not write its key file')
      process.exitCode = 1
      server.close()
      return
    }
    console.log('http://' + host(listening.bind) + under)
  })
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => {
      withdraw()
      server.close()
      server.closeAllConnections()
    })
}

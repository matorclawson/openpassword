import { createServer } from 'node:http'
import {
  randomBytes,
  createHash,
  generateKeyPairSync,
  sign,
  createPrivateKey,
  createPublicKey,
} from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  chmodSync,
  statSync,
  existsSync,
  unlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { OpenPassword } from '@openpassword/client'
import { stateDir } from '@openpassword/client/paths'

const hash = (x: string | Uint8Array) => createHash('sha256').update(x).digest('hex')
type Identity = { origin: string; id: string; key: string }
const home =
  process.env.OPENPASSWORD_HOST_HOME ||
  stateDir('openpassword-host', join(homedir(), '.config/openpassword/hosts'))
const file = (origin: string) => join(home, hash(origin) + '.json')
export async function enroll(origin: string, ticket: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  if (!/^[a-f0-9-]{36}\.[\w-]{43}$/.test(ticket))
    throw Error('That is not a connection code. Copy it from Workspace → Computers.')
  const id = ticket.slice(0, 36),
    path = file(origin)
  // Persist the complete identity before redemption, including for a lost HTTP response.
  const { privateKey } = generateKeyPairSync('ed25519')
  try {
    writeFileSync(
      path,
      JSON.stringify({
        id,
        origin,
        key: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      }),
      { mode: 0o600, flag: 'wx', flush: true },
    )
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  const identity = readIdentity(origin)
  if (identity.id !== id)
    throw Error(
      'This computer is already connected to ' +
        origin +
        ' as another computer. Remove that one under Workspace → Computers, delete ' +
        path +
        ', then run this again with a new code.',
    )
  const pub = createPublicKey(identity.key).export({ format: 'jwk' }).x
  const result = await new OpenPassword(origin).request<{ id: string }>('/v1/hosts/enroll', {
    ticket,
    key: pub,
  })
  if (result.id !== id) throw Error('Broker returned an unexpected host ID')
  console.log('Computer connected:', id)
}
type Pending = {
  origin: string
  key: string
  request_id: string
  poll_token: string
  expires_at: string
}
type Asked = {
  request_id: string
  code: string
  key_fingerprint: string
  approve_url: string
  poll_token: string
  expires_at: string
  interval_seconds: number
}
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
// Connecting without a code: this computer asks, prints a short code and a link, and waits while the owner opens the
// link, compares the code and the key fingerprint, and approves with a passkey. The key and the request are kept in a
// private file until then, so running the command again goes on waiting for the same request instead of making
// another; the identity file is written only once the owner has approved.
export async function requestConnection(origin: string, label: string, wait = delay) {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const path = file(origin),
    pendingPath = path + '.pending'
  if (existsSync(path))
    throw Error(
      'This computer is already connected to ' +
        origin +
        '. To connect it again, remove it under Workspace → Computers, delete ' +
        path +
        ', then run this again.',
    )
  const client = new OpenPassword(origin)
  let pending: Pending | undefined
  if (existsSync(pendingPath)) {
    if ((statSync(pendingPath).mode & 0o077) !== 0)
      throw Error('Pending connection file must be private')
    pending = JSON.parse(readFileSync(pendingPath, 'utf8')) as Pending
    if (Date.parse(pending.expires_at) <= Date.now()) {
      unlinkSync(pendingPath)
      pending = undefined
    } else
      console.error(
        'Still waiting for the owner to approve this computer (request ' +
          pending.request_id +
          ').',
      )
  }
  let interval = 5
  if (!pending) {
    const { privateKey } = generateKeyPairSync('ed25519')
    const key = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
    const asked = await client.request<Asked>('/v1/hosts/enrollments', {
      label,
      key: createPublicKey(key).export({ format: 'jwk' }).x,
    })
    pending = {
      origin,
      key,
      request_id: asked.request_id,
      poll_token: asked.poll_token,
      expires_at: asked.expires_at,
    }
    writeFileSync(pendingPath, JSON.stringify(pending), { mode: 0o600, flag: 'wx', flush: true })
    interval = asked.interval_seconds
    console.error(
      [
        'Ask the workspace owner to approve this computer. Open this link, signed in to OpenPassword:',
        '  ' + asked.approve_url,
        'Check that the page shows the same code and key fingerprint:',
        '  Code: ' + asked.code,
        '  Key fingerprint: ' + asked.key_fingerprint,
        'Waiting for approval until ' +
          new Date(asked.expires_at).toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
          }) +
          '…',
      ].join('\n'),
    )
  }
  for (;;) {
    const status = await client.request<{ state: string; host_id?: string }>(
      '/v1/hosts/enrollments/' + pending.request_id + '/status',
      { poll_token: pending.poll_token },
    )
    if (status.state === 'approved' && status.host_id) {
      writeFileSync(path, JSON.stringify({ id: status.host_id, origin, key: pending.key }), {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      })
      unlinkSync(pendingPath)
      console.log('Computer connected:', status.host_id)
      return status.host_id
    }
    if (status.state === 'denied') {
      unlinkSync(pendingPath)
      throw Error('The owner refused to connect this computer.')
    }
    if (status.state !== 'waiting') {
      unlinkSync(pendingPath)
      throw Error('No one approved this computer in time. Run the command again for a new code.')
    }
    await wait(interval * 1000)
  }
}
function readIdentity(origin: string) {
  const path = file(origin)
  if ((statSync(path).mode & 0o077) !== 0) throw Error('Host identity file must be private')
  const identity = JSON.parse(readFileSync(path, 'utf8')) as Identity
  if (identity.origin !== origin || !identity.id) throw Error('Host enrollment incomplete')
  return identity
}
export function serveHost(origin: string, socket: string) {
  const identity = readIdentity(origin)
  const key = createPrivateKey(identity.key)
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || !/^\/[a-f0-9]{64}$/.test(req.url || '')) {
      res.writeHead(400).end()
      return
    }
    const time = String(Date.now()),
      nonce = randomBytes(16).toString('base64url')
    const message = ['OpenPassword.host.1', identity.id, time, nonce, req.url!.slice(1)].join('.')
    const sig = sign(null, Buffer.from(message), key).toString('base64url')
    res.end([identity.id, time, nonce, sig].join('.'))
  })
  server.on('error', () => {
    console.error('Host bridge could not listen. Check the socket directory and existing bridge.')
    process.exitCode = 1
  })
  server.listen(socket, () => {
    chmodSync(socket, 0o660)
    console.error('Host bridge ready:', socket)
  })
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => server.close())
}
export { hostProof as proof } from '@openpassword/client/host-proof'

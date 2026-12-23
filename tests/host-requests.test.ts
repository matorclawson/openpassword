import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { authenticator } from './authenticator.ts'
import { keyFingerprint } from '../packages/cli/host.ts'

// A computer connects without a ticket: it asks with its label and key, the owner opens the printed link, compares
// the code and key fingerprint, and approves with a passkey (release-056, Architect dacfb79b).
test('a computer asks to connect and the owner approves it from the link with a passkey', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'host-requests-')),
    origin = 'https://vault.example',
    api = service(dir, origin)
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const send = (url: string, body?: object, headers: Record<string, string> = {}) =>
    api.inject({
      url,
      method: body ? 'POST' : 'GET',
      payload: body,
      headers: { 'openpassword-protocol-version': '1', ...headers },
    })
  const login = async (token: string) =>
    String((await send('/admin/login', { token })).headers['set-cookie']).split(';')[0]
  const cookie = await login(readFileSync(join(dir, 'operator.token'), 'utf8'))
  const member = await login(
    (await send('/admin/members', { label: 'Joe', role: 'editor' }, { cookie })).json().token,
  )
  const hostKey = () => String(generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x)
  const ask = (key: string, label = 'Build box', ip = '203.0.113.7') =>
    api.inject({
      url: '/v1/hosts/enrollments',
      method: 'POST',
      payload: { label, key },
      remoteAddress: ip,
      headers: { 'openpassword-protocol-version': '1' },
    })
  const status = (id: string, poll_token: string) =>
    send('/v1/hosts/enrollments/' + id + '/status', { poll_token })

  const key = hostKey()
  const asked = await ask(key)
  assert.equal(asked.statusCode, 200, asked.body)
  const req = asked.json()
  assert.match(req.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  assert.doesNotMatch(req.code, /[01IOL]/)
  const print = createHash('sha256')
    .update(Buffer.from(key, 'base64url'))
    .digest('hex')
    .slice(0, 16)
  assert.equal(req.key_fingerprint.replaceAll(' ', ''), print)
  const [path, link] = req.approve_url.split('#')
  assert.equal(path, origin + '/computers/approve/' + req.request_id)
  assert.deepEqual((await status(req.request_id, req.poll_token)).json(), { state: 'waiting' })
  // The poll token is the requester's alone.
  assert.equal((await status(req.request_id, link)).statusCode, 403)

  // Seeing the request needs the owner's session and the link's secret; nothing about it is listed anywhere else.
  const view = (c: string, secret: string) =>
    send('/admin/host-requests/' + req.request_id + '/view', { link: secret }, { cookie: c })
  assert.equal((await view(cookie, req.poll_token)).statusCode, 404)
  assert.equal((await view(member, link)).statusCode, 403)
  const shown = await view(cookie, link)
  assert.equal(shown.statusCode, 200, shown.body)
  assert.equal(shown.json().code, req.code)
  assert.equal(shown.json().key_fingerprint, req.key_fingerprint)
  assert.equal(shown.json().label, 'Build box')
  const workspace = async () => (await send('/admin/workspace', undefined, { cookie })).json()
  assert.equal((await workspace()).hosts.length, 0)

  // An owner without a passkey cannot connect a computer at all.
  const approveUrl = '/admin/host-requests/' + req.request_id + '/approve'
  const bare = await send(approveUrl, { link, shown_code: req.code }, { cookie })
  assert.equal(bare.statusCode, 403, bare.body)
  assert.match(bare.body, /passkey/)

  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(() => db.close())
  const passkey = authenticator('example-credential', origin)
  db.prepare('INSERT INTO passkeys VALUES(?,?,?,?,?,?)').run(
    passkey.id,
    'owner',
    'handle',
    passkey.cose,
    0,
    'fixture',
  )
  async function admin(url: string, payload: object) {
    const first = await send(url, payload, { cookie })
    if (first.statusCode !== 428) return first
    const { id, options } = first.json().approval
    const proof = await send(
      '/profile/passkeys/approve',
      { id, response: passkey.assert(options.challenge) },
      { cookie },
    )
    assert.equal(proof.statusCode, 200, proof.body)
    return send(url, payload, { cookie, 'openpassword-approval': String(proof.json().proof) })
  }

  // The approval names the code the owner was shown; another request's code is refused.
  const wrong = await admin(approveUrl, { link, shown_code: 'AAAA-AAAA' })
  assert.equal(wrong.statusCode, 409, wrong.body)
  const approved = await admin(approveUrl, { link, shown_code: req.code })
  assert.equal(approved.statusCode, 200, approved.body)
  const hostId = approved.json().host_id
  assert.deepEqual((await status(req.request_id, req.poll_token)).json(), {
    state: 'approved',
    host_id: hostId,
  })
  // The computer is in this workspace, connected with the key it asked with.
  const hosts = (await workspace()).hosts
  assert.deepEqual(
    hosts.map((h: { id: string; label: string; enrolled: number }) => [h.id, h.label, h.enrolled]),
    [[hostId, 'Build box', 1]],
  )
  assert.equal(String(db.prepare('SELECT pub FROM cli_hosts WHERE id=?').get(hostId)!.pub), key)
  // A decided request cannot be decided again, and the same key cannot be connected twice.
  assert.equal((await admin(approveUrl, { link, shown_code: req.code })).statusCode, 404)
  const again = (await ask(key, 'Build box again')).json()
  const twice = await admin('/admin/host-requests/' + again.request_id + '/approve', {
    link: again.approve_url.split('#')[1],
    shown_code: again.code,
  })
  assert.equal(twice.statusCode, 409, twice.body)

  // Refused: the computer's next poll says so.
  const other = (await ask(hostKey(), 'Laptop')).json()
  const denied = await admin('/admin/host-requests/' + other.request_id + '/deny', {
    link: other.approve_url.split('#')[1],
  })
  assert.equal(denied.statusCode, 200, denied.body)
  assert.deepEqual((await status(other.request_id, other.poll_token)).json(), { state: 'denied' })

  // Expired: ten minutes without a decision ends it.
  const late = (await ask(hostKey(), 'Old box', '203.0.113.9')).json()
  db.prepare('UPDATE host_requests SET expires=? WHERE id=?').run(Date.now() - 1, late.request_id)
  assert.deepEqual((await status(late.request_id, late.poll_token)).json(), { state: 'expired' })
  const lateApprove = await admin('/admin/host-requests/' + late.request_id + '/approve', {
    link: late.approve_url.split('#')[1],
    shown_code: late.code,
  })
  assert.equal(lateApprove.statusCode, 404)

  // At most three waiting requests from one network (IPv4 /24, IPv6 /48), so a handful of addresses in one place
  // cannot fill every slot; a refused computer is pointed at the connection code, which needs no slot.
  for (let i = 0; i < 3; i++)
    assert.equal((await ask(hostKey(), 'Box ' + i, '198.51.100.' + (4 + i))).statusCode, 200)
  const fourth = await ask(hostKey(), 'Box 4', '198.51.100.200')
  assert.equal(fourth.statusCode, 429, fourth.body)
  assert.match(fourth.json().detail, /connection code/)
  assert.equal((await ask(hostKey(), 'Elsewhere', '198.51.101.5')).statusCode, 200)
  for (const ip of ['2001:db8:1:1::1', '2001:db8:1:ffff::2', '2001:0db8:0001::3'])
    assert.equal((await ask(hostKey(), 'Six', ip)).statusCode, 200, ip)
  assert.equal((await ask(hostKey(), 'Six', '2001:db8:1:2::9')).statusCode, 429)
  assert.equal((await ask(hostKey(), 'Six', '2001:db8:2::1')).statusCode, 200)
  // An IPv4 address written as IPv6 counts in its IPv4 network.
  assert.equal((await ask(hostKey(), 'Mapped', '::ffff:198.51.100.9')).statusCode, 429)
})

test(
  '`host connect` with no code waits for the owner to approve, then proves itself as that computer',
  { timeout: 60000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'host-requests-cli-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const probe = createServer()
    probe.listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const port = (probe.address() as { port: number }).port
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    const origin = 'http://127.0.0.1:' + port,
      api = service(dir, origin)
    await api.listen({ port, host: '127.0.0.1' })
    t.after(() => api.close())
    const hostHome = join(dir, 'hosts')
    const env = {
      ...process.env,
      HOME: dir,
      OPENPASSWORD_BROKER: origin,
      OPENPASSWORD_HOST_HOME: hostHome,
      OPENPASSWORD_HOST_LABEL: 'Synthetic runner',
      OPENPASSWORD_HOST_SOCKET: join(dir, 'h.sock'),
    }
    const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
      api.inject({ method: 'POST', url, payload, headers })
    const cookie = String(
      (await post('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') }))
        .headers['set-cookie'],
    ).split(';')[0]
    const db = new DatabaseSync(join(dir, 'vault.sqlite'))
    t.after(() => db.close())
    const passkey = authenticator('example-credential', origin)
    db.prepare('INSERT INTO passkeys VALUES(?,?,?,?,?,?)').run(
      passkey.id,
      'owner',
      'handle',
      passkey.cose,
      0,
      'fixture',
    )
    async function admin(url: string, payload: object) {
      const first = await post(url, payload, { cookie })
      if (first.statusCode !== 428) return first
      const { id, options } = first.json().approval
      const proof = await post(
        '/profile/passkeys/approve',
        { id, response: passkey.assert(options.challenge) },
        { cookie },
      )
      return post(url, payload, { cookie, 'openpassword-approval': String(proof.json().proof) })
    }

    // Nothing typed at the prompt: the computer asks instead.
    function connect() {
      const child = spawn(process.execPath, ['packages/cli/dist/index.js', 'host', 'connect'], { env })
      const run = { child, out: '', error: '', done: once(child, 'close'), printed: Promise.resolve('') }
      child.stdout.on('data', (part) => (run.out += part))
      child.stdin.end('\n')
      run.printed = new Promise<string>((resolve, reject) => {
        child.stderr.on('data', (part) => {
          run.error += part
          if (/Key fingerprint: .+\n/.test(run.error)) resolve(run.error)
        })
        child.once('close', (code) => reject(Error('host connect ended with ' + code + ': ' + run.error)))
      })
      return run
    }
    const first = connect()
    const shown = await first.printed
    const url = shown.match(/(http:\/\/\S+\/computers\/approve\/(\S+)#(\S+))/)!
    const code = shown.match(/Code: (\S+)/)![1]
    const fingerprint = shown.match(/Key fingerprint: (.+)\n/)![1]
    assert.equal(url[1].startsWith(origin + '/computers/approve/'), true)
    // The fingerprint is of this computer's own key, computed here: it is the one the request holds.
    const asked = db.prepare('SELECT pub FROM host_requests WHERE id=?').get(url[2])!
    assert.equal(fingerprint, keyFingerprint(String(asked.pub)))
    // Its output lost (the terminal closed): run again, and the same request is shown again, not a new one.
    first.child.kill('SIGTERM')
    first.printed.catch(() => {})
    await first.done
    const resumed = connect()
    const reshown = await resumed.printed
    assert.match(reshown, /Still waiting for the owner/)
    assert.equal(reshown.match(/(http:\/\/\S+\/computers\/approve\/(\S+)#(\S+))/)![1], url[1])
    assert.equal(reshown.match(/Code: (\S+)/)![1], code)
    assert.equal(reshown.match(/Key fingerprint: (.+)\n/)![1], fingerprint)
    // While it waits, its key is kept privately and no identity exists yet.
    const pendingFiles = readdirSync(hostHome)
    assert.equal(pendingFiles.length, 1)
    assert.match(pendingFiles[0], /\.json\.pending$/)
    assert.equal(statSync(join(hostHome, pendingFiles[0])).mode & 0o077, 0)

    const view = await post(
      '/admin/host-requests/' + url[2] + '/view',
      { link: url[3] },
      { cookie },
    )
    assert.equal(view.json().label, 'Synthetic runner')
    assert.equal(view.json().code, code)
    const approved = await admin('/admin/host-requests/' + url[2] + '/approve', {
      link: url[3],
      shown_code: code,
    })
    assert.equal(approved.statusCode, 200, approved.body)
    assert.equal((await resumed.done)[0], 0, resumed.error)
    assert.match(resumed.out, new RegExp('Computer connected: ' + approved.json().host_id))
    // The identity, and the lock file beside it that keeps overlapping completions apart.
    const files = readdirSync(hostHome).filter((f) => !f.endsWith('.lock'))
    assert.equal(files.length, 1)
    assert.match(files[0], /\.json$/)

    // The identity works: the broker knows this computer by its signature. This process serves the CLI, so each run
    // is awaited, never run synchronously.
    async function cli(args: string[], input = '', environment: NodeJS.ProcessEnv = env) {
      const run = spawn(process.execPath, ['packages/cli/dist/index.js', ...args], { env: environment })
      let stdout = '',
        stderr = ''
      run.stdout.on('data', (part) => (stdout += part))
      run.stderr.on('data', (part) => (stderr += part))
      const closed = once(run, 'close')
      run.stdin.end(input)
      return { status: (await closed)[0] as number, stdout, stderr }
    }
    // Agents on the computer sign through its bridge, which holds the key.
    const bridge = spawn(process.execPath, ['packages/cli/dist/index.js', 'host', 'serve'], { env })
    t.after(() => bridge.kill())
    await new Promise<void>((resolve, reject) => {
      let said = ''
      bridge.stderr.on('data', (part) => {
        said += part
        if (said.includes('Host bridge ready')) resolve()
      })
      bridge.once('close', (code) => reject(Error('host serve ended with ' + code + ': ' + said)))
    })
    const self = await cli(['host', 'status'])
    assert.equal(self.status, 0, self.stderr)
    assert.equal(JSON.parse(self.stdout).host_id, approved.json().host_id)
    assert.equal(JSON.parse(self.stdout).label, 'Synthetic runner')
    assert.match(self.stderr, /Connected as Synthetic runner to /)
    // Without the bridge's setting, the account that holds the identity is still told it is connected.
    const { OPENPASSWORD_HOST_SOCKET: _, ...unbridged } = env
    const direct = await cli(['host', 'status'], '', unbridged)
    assert.equal(direct.status, 0, direct.stderr)
    assert.equal(JSON.parse(direct.stdout).host_id, approved.json().host_id)
    // Asking again is refused while this computer is connected, and names how to start over.
    const again = await cli(['host', 'connect'], '\n')
    assert.notEqual(again.status, 0)
    assert.match(again.stderr, /already connected/)
  },
)

// The built CLI's stored-secret proxy in front of a real broker, signing through the real host bridge, with a counted
// fake vendor: the app's request reaches the vendor with the stored key in its one header, and the key never reaches
// the app, the proxy's output or its log.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { request } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { authenticator } from './authenticator.ts'

// Synthetic key and service only.
const stored = 'example-stored-key-0123456789abcdef'
const vendor = 'https://api.example.com'
const policy = {
  origin: vendor,
  header: 'Authorization',
  prefix: 'Bearer ',
  methods: ['GET', 'POST'],
  paths: ['/v1/speech', '/v1/voices'],
  headers: ['x-trace'],
  opaque_writes: true,
}

test(
  'an unmodified vendor client uses a stored secret through the loopback proxy',
  { timeout: 60000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'op-sproxy-')),
      socket = join(dir, 'host.sock')
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const probe = createServer()
    const listen = once(probe, 'listening')
    probe.listen(socket)
    try {
      await listen
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EPERM') {
        t.skip('Unix sockets denied by the execution environment')
        return
      }
      throw e
    }
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    const portProbe = createServer()
    portProbe.listen(0, '127.0.0.1')
    await once(portProbe, 'listening')
    const port = (portProbe.address() as { port: number }).port
    await new Promise<void>((resolve) => portProbe.close(() => resolve()))
    const origin = 'http://127.0.0.1:' + port
    const audio = Buffer.from([0xff, 0xfb, 0x90, 0x00, 7, 7, 7])
    const sent: { url: string; method: string; headers: Headers; body: Buffer }[] = []
    const api = service(
      dir,
      origin,
      async (u, init) => {
        sent.push({
          url: String(u),
          method: String(init?.method ?? 'GET'),
          headers: new Headers(init?.headers),
          body: init?.body ? Buffer.from(init.body as unknown as Uint8Array) : Buffer.alloc(0),
        })
        return new Response(audio, {
          headers: { 'content-type': 'audio/mpeg', 'set-cookie': 'a=b' },
        })
      },
      undefined,
      undefined,
      // Names are answered here, never by DNS, with a public address that is never contacted.
      { lookup: async () => [{ address: '93.184.215.14', family: 4 }] },
    )
    await api.listen({ port, host: '127.0.0.1' })
    const children: ChildProcess[] = []
    t.after(async () => {
      for (const child of children) child.kill()
      await api.close()
    })
    const env = {
      ...process.env,
      HOME: dir,
      OPENPASSWORD_BROKER: origin,
      OPENPASSWORD_HOST_SOCKET: socket,
    }
    const cli = (agent: string, ...args: string[]) => {
      const child = spawn(process.execPath, ['packages/cli/dist/index.js', ...args], {
        env: { ...env, OPENPASSWORD_AGENT: agent, OPENPASSWORD_SECRET_PROXY_WAIT: '5' },
      })
      children.push(child)
      return child
    }
    async function run(agent: string, args: string[], input = '') {
      const child = cli(agent, ...args)
      let error = ''
      child.stderr.on('data', (part) => (error += part))
      const done = once(child, 'close')
      child.stdin.end(input)
      assert.equal((await done)[0], 0, args.join(' ') + ' ' + error)
    }
    // Once the owner has a passkey every console change asks for it: the answer is given and the change sent again.
    let passkey: ReturnType<typeof authenticator> | undefined
    const send = async (method: 'POST' | 'PUT', url: string, payload: object, cookie = '') => {
      let res = await api.inject({ method, url, payload, headers: { cookie } })
      if (res.statusCode === 428 && passkey) {
        const { id, options } = res.json().approval
        const proof = await api.inject({
          method: 'POST',
          url: '/profile/passkeys/approve',
          payload: { id, response: passkey.assert(options.challenge) },
          headers: { cookie },
        })
        assert.equal(proof.statusCode, 200, proof.body)
        res = await api.inject({
          method,
          url,
          payload,
          headers: { cookie, 'openpassword-approval': String(proof.json().proof) },
        })
      }
      return res
    }
    const cookie = String(
      (
        await send('POST', '/admin/login', {
          token: readFileSync(join(dir, 'operator.token'), 'utf8'),
        })
      ).headers['set-cookie'],
    ).split(';')[0]
    // Setting a call policy and approving a paid call need the owner's passkey.
    passkey = authenticator('example-credential', origin)
    const db = new DatabaseSync(join(dir, 'vault.sqlite'))
    db.prepare('INSERT INTO passkeys VALUES(?,?,?,?,?,?)').run(
      passkey.id,
      'owner',
      'handle',
      passkey.cose,
      0,
      'fixture',
    )
    db.close()
    const { ticket } = (
      await send('POST', '/admin/hosts', { label: 'example runner' }, cookie)
    ).json()
    await run('', ['host', 'connect'], ticket + '\n')
    const bridge = cli('', 'host', 'serve')
    await once(bridge.stderr, 'data')
    const connection = (
      await send(
        'POST',
        '/admin/connections',
        {
          provider: 'stored_secret',
          label: 'Speech',
          external_identity: 'speech-1',
          secret: stored,
        },
        cookie,
      )
    ).json().connection_id as string
    const set = await send(
      'PUT',
      '/admin/connections/' + connection + '/call-policy',
      policy,
      cookie,
    )
    assert.equal(set.statusCode, 200, set.body)
    // The app's own profile, granted the call on this connection and nothing else.
    const file = join(dir, 'bundle.json')
    writeFileSync(
      file,
      JSON.stringify({
        name: 'Example secret proxy',
        lines: [
          {
            label: 'narrator',
            provider: 'stored_secret',
            operations: ['stored_secret.call'],
            hours: 1,
          },
        ],
      }),
    )
    const codes = join(dir, 'codes')
    await run('', ['bundle', 'submit', file, codes])
    const index = JSON.parse(readFileSync(join(codes, 'bundle.json'), 'utf8'))
    const approved = await send(
      'POST',
      '/admin/bundles/' + index.bundle_id + '/approve',
      { shown_sha256: index.sha256, connections: { stored_secret: connection } },
      cookie,
    )
    assert.equal(approved.statusCode, 200, approved.body)
    await run('narrator', ['bundle', 'collect'], readFileSync(join(codes, 'line-001.code'), 'utf8'))

    // Another connection's name is refused before anything listens.
    const wrong = cli('narrator', 'host', 'secret-proxy', 'Elsewhere')
    let refusal = ''
    wrong.stderr.on('data', (part) => (refusal += part))
    assert.equal((await once(wrong, 'close'))[0], 1, refusal)
    assert.match(refusal, /another connection/)

    const child = cli('narrator', 'host', 'secret-proxy', 'Speech')
    let said = ''
    child.stderr.on('data', (part) => (said += part))
    const [first] = await once(child.stdout, 'data')
    const base = new URL(String(first).trim())
    assert.equal(base.hostname, '127.0.0.1')
    while (!said.includes('.key')) await once(child.stderr, 'data')
    const keyFile = said.match(/API key for this proxy is in (.+)/)![1].trim()
    assert.equal(statSync(keyFile).mode & 0o777, 0o600)
    const own = readFileSync(keyFile, 'utf8').trim()
    const call = (
      method: string,
      path: string,
      body?: Buffer | string,
      headers: Record<string, string> = {},
    ) =>
      new Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }>(
        (resolve, reject) => {
          const req = request(
            {
              host: '127.0.0.1',
              port: base.port,
              method,
              path,
              headers: { authorization: 'Bearer ' + own, ...headers },
            },
            (res) => {
              const parts: Buffer[] = []
              res.on('data', (p: Buffer) => parts.push(p))
              res.on('end', () =>
                resolve({
                  status: res.statusCode!,
                  headers: res.headers,
                  body: Buffer.concat(parts),
                }),
              )
              res.on('error', reject)
            },
          )
          req.on('error', reject)
          req.end(body)
        },
      )

    // The vendor key itself is no key to the proxy.
    assert.equal(
      (await call('GET', '/v1/voices', undefined, { authorization: 'Bearer ' + stored })).status,
      401,
    )
    assert.equal(sent.length, 0)
    // A read goes straight through.
    const voices = await call('GET', '/v1/voices?lang=en', undefined, {
      'x-trace': 't1',
      cookie: 'dropped',
    })
    assert.equal(voices.status, 200, voices.body.toString())
    assert.deepEqual(voices.body, audio)
    assert.equal(voices.headers['set-cookie'], undefined)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].url, vendor + '/v1/voices?lang=en')
    assert.equal(sent[0].headers.get('authorization'), 'Bearer ' + stored)
    assert.equal(sent[0].headers.get('x-trace'), 't1')
    assert.equal(sent[0].headers.get('cookie'), null)
    // A write waits for the owner; approved, it runs once.
    const pending = call('POST', '/v1/speech', '{"text":"hello"}', {
      'content-type': 'application/json',
    })
    let approval: { id: string } | undefined
    for (let i = 0; i < 100 && !approval; i++) {
      await new Promise((r) => setTimeout(r, 50))
      const list = await api.inject({ method: 'GET', url: '/admin/workspace', headers: { cookie } })
      approval = list.json().approvals[0]
    }
    assert.ok(approval, 'a pending approval')
    const decided = await send(
      'POST',
      '/admin/approvals/' + approval!.id,
      { approve: true },
      cookie,
    )
    assert.equal(decided.statusCode, 200, decided.body)
    const spoken = await pending
    assert.equal(spoken.status, 200, spoken.body.toString())
    assert.deepEqual(spoken.body, audio)
    assert.equal(sent.length, 2)
    assert.equal(sent[1].method, 'POST')
    assert.equal(sent[1].body.toString(), '{"text":"hello"}')
    assert.equal(sent[1].headers.get('authorization'), 'Bearer ' + stored)
    // Neither key ever appears in what the proxy printed; one log line per request.
    assert.ok(!said.includes(stored))
    assert.ok(!said.includes(own))
    // A line is written once its answer has gone, so the last one may still be on its way.
    const logged = () => said.split('\n').filter((l) => l.startsWith('{') && l.endsWith('}'))
    for (let i = 0; i < 40 && logged().length < 3; i++) await new Promise((r) => setTimeout(r, 50))
    const lines = logged()
    assert.equal(lines.length, 3)
    assert.deepEqual(
      lines.map((l) => JSON.parse(l).outcome),
      ['refused', 'sent', 'sent'],
    )
    const closed = once(child, 'close')
    child.kill('SIGTERM')
    await closed
    assert.throws(() => statSync(keyFile), { code: 'ENOENT' })
  },
)

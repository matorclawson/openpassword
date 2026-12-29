// Exercises the actual CLI and Unix signer under one UID. OS group isolation needs a staging host.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { connect, createServer } from 'node:net'
import { once } from 'node:events'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { service } from '../server/service.ts'

test(
  'built CLI enrolls a host, runs the signing socket, pairs an agent and invokes whoami',
  { timeout: 20000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'op-socket-')),
      socket = join(dir, 'host.sock')
    // The bridge stops before its folder goes; left running it puts its socket back and the removal fails.
    let stop = async () => {}
    t.after(async () => {
      await stop()
      rmSync(dir, { recursive: true, force: true })
    })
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
    const origin = 'http://127.0.0.1:' + port,
      api = service(dir, origin)
    await api.listen({ port, host: '127.0.0.1' })
    t.after(() => api.close())
    const env = {
      ...process.env,
      HOME: dir,
      OPENPASSWORD_BROKER: origin,
      OPENPASSWORD_HOST_SOCKET: socket,
      OPENPASSWORD_AGENT: 'codex',
    }
    const cli = (...args: string[]) =>
      spawn(process.execPath, ['packages/cli/dist/index.js', ...args], { env })
    const post = (url: string, payload: object, cookie = '') =>
      api.inject({ method: 'POST', url, payload, headers: { cookie } })
    const cookie = String(
      (await post('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') }))
        .headers['set-cookie'],
    ).split(';')[0]
    const { ticket } = (await post('/admin/hosts', { label: 'test host' }, cookie)).json()
    const enroll = cli('host', 'connect'),
      enrolled = once(enroll, 'exit')
    enroll.stdin.end(ticket + '\n')
    assert.equal((await enrolled)[0], 0)
    const bridge = cli('host', 'serve')
    stop = async () => {
      if (bridge.exitCode !== null || bridge.signalCode !== null) return
      const gone = once(bridge, 'exit')
      bridge.kill()
      await gone
    }
    await once(bridge.stderr, 'data')
    // The socket is deleted under the running bridge, as a cleaner of temporary folders does: it comes back.
    rmSync(socket)
    for (let i = 0; i < 100 && !existsSync(socket); i++) await new Promise((resolve) => setTimeout(resolve, 100))
    assert.ok(existsSync(socket), 'the bridge listens at its path again')
    const agent = cli('pair')
    t.after(() => {
      agent.kill()
    })
    const paired = once(agent, 'exit')
    const [line] = await once(agent.stdout, 'data')
    const request = String(line).split(' ')[2]
    const conn = (
      await post(
        '/admin/connections',
        { provider: 'github_read', label: 'test', external_identity: 'test', secret: 'synthetic' },
        cookie,
      )
    ).json().connection_id
    const result = await post(
      '/admin/grants',
      {
        host_request: request,
        connection_id: conn,
        label: 'codex',
        operations: ['github.user.get'],
        hours: 1,
      },
      cookie,
    )
    assert.equal(result.statusCode, 200, result.body)
    assert.equal((await paired)[0], 0)
    const dest = join(dir, 'codex-launcher')
    const prepared = cli('harness', 'prepare', 'codex', dest)
    assert.equal((await once(prepared, 'exit'))[0], 0)
    const check = spawn(join(dest, 'openpassword-agent'), ['whoami'], { env }),
      done = once(check, 'exit')
    const [who] = await once(check.stdout, 'data')
    assert.equal(JSON.parse(String(who)).device_id, result.json().device_id)
    assert.equal((await done)[0], 0)

    // The server moves to another address: the computer and its agent access follow without pairing again.
    // Agents sign through the bridge, which signs what it is handed; the move itself reads the identity file.
    const moved = { ...env, OPENPASSWORD_BROKER: 'http://localhost:' + port }
    // While the old address says the server is there, nothing follows to another.
    const early = spawn(process.execPath, ['packages/cli/dist/index.js', 'host', 'move', origin], { env: moved })
    let refused = ''
    early.stderr.on('data', (chunk) => (refused += chunk))
    assert.equal((await once(early, 'close'))[0], 1)
    assert.match(refused, /says the server is at .* Nothing was moved/)
    await api.close()
    const there = service(dir, moved.OPENPASSWORD_BROKER)
    await there.listen({ port, host: '127.0.0.1' })
    t.after(() => there.close())
    const run = async (vars: NodeJS.ProcessEnv, ...args: string[]) => {
      const child = spawn(process.execPath, ['packages/cli/dist/index.js', ...args], { env: vars })
      let out = '',
        err = ''
      child.stdout.on('data', (chunk) => (out += chunk))
      child.stderr.on('data', (chunk) => (err += chunk))
      const [code] = await once(child, 'close')
      return { code, out, err }
    }
    assert.notEqual((await run(moved, 'whoami')).code, 0)
    const move = await run(moved, 'host', 'move', origin)
    assert.equal(move.code, 0, move.err)
    assert.match(move.err, /Agent access moved: 1\./)
    const after = await run(moved, 'whoami')
    assert.equal(after.code, 0, after.err)
    assert.equal(JSON.parse(after.out).device_id, result.json().device_id)
    assert.notEqual((await run(env, 'whoami')).code, 0)
    const again = await run(moved, 'host', 'move', origin)
    assert.equal(again.code, 0, again.err)
    assert.match(again.err, /Agent access moved: 0\./)
  },
)

test('the bridge takes over a socket left by a killed one, and nothing else', { timeout: 20000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-stale-')),
    socket = join(dir, 'host.sock'),
    origin = 'https://vault.example'
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { privateKey } = generateKeyPairSync('ed25519')
  writeFileSync(
    join(dir, createHash('sha256').update(origin).digest('hex') + '.json'),
    JSON.stringify({ id: 'example', origin, key: privateKey.export({ format: 'pem', type: 'pkcs8' }) }),
    { mode: 0o600 },
  )
  const serve = (path: string) => {
    const child = spawn(process.execPath, ['packages/cli/dist/index.js', 'host', 'serve'], {
      env: { ...process.env, HOME: dir, OPENPASSWORD_HOST_HOME: dir, OPENPASSWORD_BROKER: origin, OPENPASSWORD_HOST_SOCKET: path },
    })
    t.after(() => {
      child.kill('SIGKILL')
    })
    return child
  }
  const said = async (child: ReturnType<typeof serve>) => String((await once(child.stderr, 'data'))[0])
  const answers = () =>
    new Promise<boolean>((resolve) => {
      const probe = connect(socket, () => {
        probe.destroy()
        resolve(true)
      })
      probe.on('error', () => resolve(false))
    })
  const first = serve(socket)
  assert.match(await said(first), /ready/)
  const gone = once(first, 'exit')
  first.kill('SIGKILL')
  await gone
  const second = serve(socket)
  assert.match(await said(second), /ready/)
  assert.equal(await answers(), true)
  // A second bridge does not take a live one's place.
  const third = serve(socket),
    ended = once(third, 'exit')
  assert.match(await said(third), /could not listen/)
  assert.equal((await ended)[0], 1)
  assert.equal(await answers(), true)
  // Several starting together over a left socket: one serves, and no other removes what it bound.
  const stop = async (child: ReturnType<typeof serve>) => {
    const ended = once(child, 'exit')
    child.kill('SIGKILL')
    await ended
  }
  await stop(second)
  const together = [serve(socket), serve(socket), serve(socket), serve(socket)]
  const heard = await Promise.all(together.map(said))
  assert.equal(heard.filter((line) => /ready/.test(line)).length, 1, heard.join(''))
  assert.equal(heard.filter((line) => /could not listen/.test(line)).length, 3, heard.join(''))
  assert.equal(await answers(), true)
  await stop(together[heard.findIndex((line) => /ready/.test(line))])
  // While another holds the lock, a left socket is not touched.
  const held = new DatabaseSync(socket + '.lock')
  held.exec('BEGIN EXCLUSIVE')
  assert.match(await said(serve(socket)), /could not listen/)
  assert.equal(existsSync(socket), true)
  held.close()
  // Told to stop while it is still asking whether anybody listens: it removes nothing and does not start serving.
  const stopped = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '-e',
      `import('./packages/cli/host.ts').then((m) => {
        m.serveHost(${JSON.stringify(origin)}, ${JSON.stringify(socket)})
        process.nextTick(() => process.emit('SIGTERM'))
      })`,
    ],
    { env: { ...process.env, OPENPASSWORD_HOST_HOME: dir } },
  )
  t.after(() => {
    stopped.kill('SIGKILL')
  })
  let output = ''
  stopped.stderr.on('data', (chunk) => (output += chunk))
  assert.equal((await once(stopped, 'close'))[0], 0, output)
  assert.equal(output, '')
  assert.equal(existsSync(socket), true)
  // A socket that cannot be removed ends with the same message, not a crash. The lock is kept elsewhere, so that the
  // bridge gets as far as the removal.
  const elsewhere = mkdtempSync(join(tmpdir(), 'op-lock-'))
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }))
  rmSync(socket + '.lock')
  symlinkSync(join(elsewhere, 'lock'), socket + '.lock')
  chmodSync(dir, 0o500)
  const stuck = await said(serve(socket))
  chmodSync(dir, 0o700)
  assert.match(stuck, /^Host bridge could not listen/)
  // A file that is not a socket is left as it is.
  const file = join(dir, 'kept')
  writeFileSync(file, 'kept')
  const fourth = serve(file)
  assert.match(await said(fourth), /could not listen/)
  assert.equal(readFileSync(file, 'utf8'), 'kept')
})

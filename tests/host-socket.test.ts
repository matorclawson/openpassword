// Exercises the actual CLI and Unix signer under one UID. OS group isolation needs a staging host.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { service } from '../server/service.ts'

test(
  'built CLI enrolls a host, runs the signing socket, pairs an agent and invokes whoami',
  { timeout: 20000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'op-socket-')),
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
    t.after(() => {
      bridge.kill()
    })
    await once(bridge.stderr, 'data')
    // Only the account that runs the bridge can open its socket, unless the owner asked for group access.
    assert.equal(statSync(socket).mode & 0o777, 0o600)
    // Group access is a choice made when the computer is connected and again when its bridge starts; only then is the socket
    // opened to a group.
    const groupDir = mkdtempSync(join(tmpdir(), 'op-group-')),
      groupSocket = join(groupDir, 'host.sock')
    t.after(() => rmSync(groupDir, { recursive: true, force: true }))
    chmodSync(groupDir, 0o770)
    const exits = async (child: ReturnType<typeof spawn>, why: string) => {
      t.after(() => {
        child.kill()
      })
      const ended = await Promise.race([
        once(child, 'exit').then(([code]) => ({ code })),
        new Promise<{ code: 'still running' }>((done) => setTimeout(() => done({ code: 'still running' }), 5000)),
      ])
      assert.ok(typeof ended.code === 'number' && ended.code !== 0, why + ', got ' + ended.code)
    }
    // A computer connected without group access cannot start a group bridge, however loose or strict its directory.
    await exits(
      spawn(process.execPath, ['packages/cli/dist/index.js', 'host', 'serve', '--group-access'], {
        env: { ...env, OPENPASSWORD_HOST_SOCKET: groupSocket },
      }),
      'a computer connected without group access must not serve a group',
    )
    // One connected with it says so to the broker, which lists it, and its bridge may serve the group.
    const groupHome = join(groupDir, 'host-home'),
      groupEnv = { ...env, OPENPASSWORD_HOST_HOME: groupHome, OPENPASSWORD_HOST_SOCKET: groupSocket }
    const groupTicket = (await post('/admin/hosts', { label: 'group host' }, cookie)).json().ticket
    const groupConnect = spawn(process.execPath, ['packages/cli/dist/index.js', 'host', 'connect', '--group-access'], {
      env: groupEnv,
    })
    const groupConnected = once(groupConnect, 'exit')
    groupConnect.stdin.end(groupTicket + '\n')
    assert.equal((await groupConnected)[0], 0)
    const listed = (await api.inject({ url: '/admin/workspace', headers: { cookie } })).json().hosts
    assert.deepEqual(listed.map((h: { label: string; group_access: number }) => [h.label, h.group_access]).sort(), [
      ['group host', 1],
      ['test host', 0],
    ])
    const grouped = spawn(process.execPath, ['packages/cli/dist/index.js', 'host', 'serve', '--group-access'], { env: groupEnv })
    t.after(() => {
      grouped.kill()
    })
    await once(grouped.stderr, 'data')
    assert.equal(statSync(groupSocket).mode & 0o777, 0o660)
    // Without the flag the same directory is refused and the bridge does not start.
    await exits(
      spawn(process.execPath, ['packages/cli/dist/index.js', 'host', 'serve'], {
        env: { ...groupEnv, OPENPASSWORD_HOST_SOCKET: join(groupDir, 'other.sock') },
      }),
      'a loose socket directory must stop the bridge',
    )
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
  },
)

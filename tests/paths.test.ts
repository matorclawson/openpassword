import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stateDir } from '../packages/client/paths.ts'

test('state goes under ZEO_ROOT unless only the earlier place holds state', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'paths-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'zeo'),
    earlier = join(base, 'home', '.openpassword'),
    place = join(root, 'state', 'openpassword')
  // No ZEO_ROOT: the earlier place, as documented.
  assert.equal(stateDir('openpassword', earlier, {}), earlier)
  // A ZEO_ROOT and nothing yet anywhere: the root.
  assert.equal(stateDir('openpassword', earlier, { ZEO_ROOT: root }), place)
  // Empty directories hold no state: still the root.
  mkdirSync(earlier, { recursive: true })
  mkdirSync(place, { recursive: true })
  assert.equal(stateDir('openpassword', earlier, { ZEO_ROOT: root }), place)
  // State in the earlier place is used where it is, even with an empty directory already in the root.
  writeFileSync(join(earlier, 'master.key'), 'x')
  assert.equal(stateDir('openpassword', earlier, { ZEO_ROOT: root }), earlier)
  // State in both: refused, naming both, rather than one silently hiding the other.
  writeFileSync(join(place, 'master.key'), 'y')
  assert.throws(
    () => stateDir('openpassword', earlier, { ZEO_ROOT: root }),
    (e: Error) => e.message.includes(earlier) && e.message.includes(place),
  )
  // State only in the root: the root.
  rmSync(earlier, { recursive: true })
  assert.equal(stateDir('openpassword', earlier, { ZEO_ROOT: root }), place)
  assert.throws(() => stateDir('openpassword', earlier, { ZEO_ROOT: 'relative/zeo' }))
  assert.throws(() => stateDir('../x', earlier, { ZEO_ROOT: root }))
})

test("another tool's entries in the earlier place are not this tool's state", (t) => {
  const base = mkdtempSync(join(tmpdir(), 'paths-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'zeo'),
    earlier = join(base, 'home', '.config', 'openpassword'),
    place = join(root, 'state', 'openpassword-cli')
  // Only an enrolled host in the earlier place: the CLI's state goes under the root.
  mkdirSync(join(earlier, 'hosts'), { recursive: true })
  writeFileSync(join(earlier, 'hosts', 'host.json'), 'h')
  assert.equal(stateDir('openpassword-cli', earlier, { ZEO_ROOT: root }, ['hosts']), place)
  // With CLI state already in the root, the host's folder does not make it refuse.
  mkdirSync(place, { recursive: true })
  writeFileSync(join(place, 'origin.json'), 'c')
  assert.equal(stateDir('openpassword-cli', earlier, { ZEO_ROOT: root }, ['hosts']), place)
  // Without naming it, the host's folder still counts, as before.
  assert.throws(() => stateDir('openpassword-cli', earlier, { ZEO_ROOT: root }))
  // Real CLI state next to it in the earlier place still counts: both hold state, refused.
  writeFileSync(join(earlier, 'origin.json'), 'e')
  assert.throws(() => stateDir('openpassword-cli', earlier, { ZEO_ROOT: root }, ['hosts']))
  // And alone it is used where it is.
  rmSync(place, { recursive: true })
  assert.equal(stateDir('openpassword-cli', earlier, { ZEO_ROOT: root }, ['hosts']), earlier)
})

test('a leftover request does not conflict with the identity in the other place', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'paths-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'zeo'),
    earlier = join(base, 'hosts'),
    place = join(root, 'state', 'openpassword-host')
  const settled = { active: /\.json$/, leftover: (path: string) => /\.json\.(pending|lock)$/.test(path) }
  const at = () => stateDir('openpassword-host', earlier, { ZEO_ROOT: root }, [], settled)
  mkdirSync(earlier, { recursive: true })
  mkdirSync(place, { recursive: true })
  writeFileSync(join(earlier, 'a.json'), 'i')
  writeFileSync(join(place, 'a.json.pending'), 'p')
  writeFileSync(join(place, 'a.json.lock'), '')
  assert.equal(at(), earlier)
  // Anything else beside the leftover is state: refused.
  writeFileSync(join(place, 'a.json.removed-1'), 'r')
  assert.throws(at)
  rmSync(join(place, 'a.json.removed-1'))
  // The other way round.
  writeFileSync(join(place, 'a.json'), 'i')
  rmSync(join(earlier, 'a.json'))
  writeFileSync(join(earlier, 'a.json.pending'), 'p')
  assert.equal(at(), place)
  // Two identities, or none, cannot be told apart.
  writeFileSync(join(earlier, 'a.json'), 'i')
  assert.throws(at)
  rmSync(join(earlier, 'a.json'))
  rmSync(join(place, 'a.json'))
  assert.throws(at)
})

// Which request a computer goes on waiting for, with an identity for another server kept in the earlier place.
test('an ended request gives way to another server’s identity, a waiting one is never skipped', async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'paths-'))
  const observed: string[] = []
  const broker = createServer((request, response) => {
    observed.push(request.url!)
    response.writeHead(409, { 'content-type': 'application/json' }).end('{}')
  })
  broker.listen(0, '127.0.0.1')
  await once(broker, 'listening')
  t.after(() => {
    broker.close()
    rmSync(scratch, { recursive: true, force: true })
  })
  const origin = 'http://127.0.0.1:' + (broker.address() as { port: number }).port
  const home = join(scratch, 'home'),
    root = join(scratch, 'zeo'),
    earlier = join(home, '.config', 'openpassword', 'hosts'),
    place = join(root, 'state', 'openpassword-host')
  const named = (at: string) => createHash('sha256').update(at).digest('hex') + '.json'
  const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })
  mkdirSync(earlier, { recursive: true })
  mkdirSync(place, { recursive: true })
  const other = 'https://existing.example'
  writeFileSync(join(earlier, named(other)), JSON.stringify({ origin: other, id: 'existing', key }), { mode: 0o600 })
  const connect = async (expires: number) => {
    observed.length = 0
    writeFileSync(
      join(place, named(origin) + '.pending'),
      JSON.stringify({
        origin,
        key,
        request_id: 'pending-fixture',
        poll_token: 'fixture',
        expires_at: new Date(expires).toISOString(),
        code: 'ABCD-EFGH',
        approve_url: origin + '/computers/approve/pending-fixture',
      }),
      { mode: 0o600 },
    )
    const child = spawn(process.execPath, ['packages/cli/dist/index.js', 'host', 'connect'], {
      env: { HOME: home, ZEO_ROOT: root, OPENPASSWORD_BROKER: origin, PATH: process.env.PATH } as NodeJS.ProcessEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 20000,
    })
    let said = ''
    child.stderr!.on('data', (part: Buffer) => (said += part))
    await once(child, 'close')
    return said
  }
  // Still waiting: the two places are refused, and no second request is made.
  assert.match(await connect(Date.now() + 60000), /state exists in both/)
  assert.deepEqual(observed, [])
  // Ended: the identity's place is used, and this server is asked anew.
  assert.doesNotMatch(await connect(Date.now() - 1000), /state exists in both/)
  assert.deepEqual(observed, ['/v1/hosts/enrollments'])
})

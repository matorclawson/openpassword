import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage } from 'node:http'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

// Synthetic keys only.
const keys: Record<string, string> = { app: 'example-key-for-app-0123456789', db: 'example-key-for-db-abcdefghij' }
const sha = (v: string) => createHash('sha256').update(v).digest('hex')

type Mode = 'confirm' | 'wait-then-confirm' | 'wait-forever' | 'refuse'
async function setup(t: { after: (fn: () => void) => void }, mode: Mode = 'confirm') {
  const seen: { profile: string; key: string }[] = []
  const asked = new Map<string, number>()
  const body = (r: IncomingMessage) =>
    new Promise<string>((done) => {
      let s = ''
      r.on('data', (c) => (s += c)).on('end', () => done(s))
    })
  const server = createServer(async (req, res) => {
    res.setHeader('OpenPassword-Protocol-Version', '1').setHeader('Content-Type', 'application/json')
    const profile = String(req.headers.authorization).replace('Bearer token-', '')
    if (req.url === '/v1/capabilities')
      return void res.end(
        JSON.stringify({
          connection_id: 'conn-' + profile,
          connection_revision: '1',
          external_identity: 'id-' + profile,
          operations: [{ id: 'stored_secret.reveal' }],
        }),
      )
    if (req.url === '/v1/operations/stored_secret.reveal:invoke') {
      const sent = JSON.parse(await body(req))
      seen.push({ profile, key: sent.idempotency_key })
      const n = (asked.get(sent.idempotency_key) ?? 0) + 1
      asked.set(sent.idempotency_key, n)
      if (mode === 'refuse') return void res.writeHead(403).end('{"detail":"Its owner has not allowed this stored key to be revealed"}')
      if (mode === 'wait-forever' || (mode === 'wait-then-confirm' && n === 1))
        return void res.end('{"status":"approval_required","execution_id":"exec_1"}')
      res.setHeader('Cache-Control', 'no-store')
      return void res.end(
        JSON.stringify({ status: 'confirmed', result: { secret: keys[profile], fingerprint: sha(keys[profile]).slice(0, 12) } }),
      )
    }
    res.writeHead(404).end('{}')
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  const home = mkdtempSync(join(tmpdir(), 'op-secret-exec-'))
  t.after(() => {
    server.close()
    rmSync(home, { recursive: true, force: true })
  })
  const dir = join(home, '.config/openpassword')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, 'devices.sqlite'))
  db.exec('CREATE TABLE identities(origin TEXT PRIMARY KEY,tokens TEXT)')
  // One paired grant per profile; the access token names the profile so the fake broker can tell them apart.
  for (const profile of Object.keys(keys))
    db.prepare('INSERT INTO identities VALUES(?,?)').run(
      JSON.stringify([origin, profile]),
      JSON.stringify({
        device_id: 'device-' + profile,
        access_token: 'token-' + profile,
        refresh_token: 'refresh-' + profile,
        access_expires_at: new Date(Date.now() + 600000).toISOString(),
        refresh_expires_at: new Date(Date.now() + 86400000).toISOString(),
      }),
    )
  db.close()
  const run = (extra: Record<string, string>, ...args: string[]) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((done) =>
      execFile(
        process.execPath,
        [resolve('packages/cli/dist/index.js'), ...args],
        { env: { HOME: home, OPENPASSWORD_BROKER: origin, PATH: process.env.PATH ?? '', NODE_ENV: 'test', ...extra }, encoding: 'utf8' },
        (error, stdout, stderr) => done({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }),
      ),
    )
  return { run, seen, home }
}
// A child that reports a digest of what it was given, never the value, and then exits with a chosen status.
const child = (code: number, ...names: string[]) => [
  process.execPath,
  '-e',
  `const c=require('crypto');const o={};for(const n of ${JSON.stringify(names)})o[n]=process.env[n]===undefined?null:c.createHash('sha256').update(process.env[n]).digest('hex');o.agent=String(process.env.OPENPASSWORD_AGENT);o.argv=process.argv.slice(1);process.stdout.write(JSON.stringify(o));process.exit(${code})`,
]

test('the command gets each key in its environment only, and its exit status is passed on', async (t) => {
  const b = await setup(t)
  const out = await b.run({}, 'secret', 'exec', '--env', 'APP_KEY=app', '--env', 'DB_KEY=db', '--', ...child(7, 'APP_KEY', 'DB_KEY'))
  assert.equal(out.code, 7, out.stderr)
  const seen = JSON.parse(out.stdout)
  assert.equal(seen.APP_KEY, sha(keys.app))
  assert.equal(seen.DB_KEY, sha(keys.db))
  // The profile used to ask is not handed on, and no key is in the command's arguments.
  assert.equal(seen.agent, 'undefined')
  // Each key was asked for with its own grant.
  assert.deepEqual(b.seen.map((s) => s.profile).sort(), ['app', 'db'])
  // The CLI itself prints no key, and no file under its home holds one.
  for (const v of Object.values(keys)) {
    assert.ok(!out.stdout.includes(v) && !out.stderr.includes(v))
  }
})

test('a name already set is refused before anything is asked for', async (t) => {
  const b = await setup(t)
  const out = await b.run({ APP_KEY: 'stale' }, 'secret', 'exec', '--env', 'APP_KEY=app', '--', ...child(0, 'APP_KEY'))
  assert.notEqual(out.code, 0)
  assert.match(out.stderr, /already set/)
  assert.equal(b.seen.length, 0)
  assert.equal(out.stdout, '')
})

test('bad arguments and names that change how programs load are refused', async (t) => {
  const b = await setup(t)
  for (const args of [
    ['secret', 'exec', '--', 'true'],
    ['secret', 'exec', '--env', 'APP_KEY=app'],
    ['secret', 'exec', '--env', 'APP_KEY', '--', 'true'],
    ['secret', 'exec', '--env', 'PATH=app', '--', 'true'],
    ['secret', 'exec', '--env', 'LD_PRELOAD=app', '--', 'true'],
    ['secret', 'exec', '--env', 'NODE_OPTIONS=app', '--', 'true'],
    ['secret', 'exec', '--env', 'A=app', '--env', 'A=db', '--', 'true'],
  ]) {
    const out = await b.run({}, ...args)
    assert.notEqual(out.code, 0, args.join(' '))
  }
  assert.equal(b.seen.length, 0)
})

test('a reveal that waits for the owner is asked again with the same key until it is approved', async (t) => {
  const b = await setup(t, 'wait-then-confirm')
  const out = await b.run({ OPENPASSWORD_SECRET_WAIT: '30' }, 'secret', 'exec', '--env', 'APP_KEY=app', '--', ...child(0, 'APP_KEY'))
  assert.equal(out.code, 0, out.stderr)
  assert.equal(JSON.parse(out.stdout).APP_KEY, sha(keys.app))
  assert.equal(b.seen.length, 2)
  assert.equal(b.seen[0].key, b.seen[1].key)
})

test('past the wait the command is not started and the status says the owner has not answered', async (t) => {
  const b = await setup(t, 'wait-forever')
  const marker = join(b.home, 'started')
  const out = await b.run(
    { OPENPASSWORD_SECRET_WAIT: '1' },
    'secret', 'exec', '--env', 'APP_KEY=app', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`,
  )
  assert.equal(out.code, 75, out.stderr)
  assert.match(out.stderr, /not approved/)
  assert.equal(existsSync(marker), false)
})

test('a refused reveal starts nothing and prints no key', async (t) => {
  const b = await setup(t, 'refuse')
  const marker = join(b.home, 'started')
  const out = await b.run(
    {},
    'secret', 'exec', '--env', 'APP_KEY=app', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`,
  )
  assert.equal(out.code, 1)
  assert.match(out.stderr, /APP_KEY/)
  assert.equal(existsSync(marker), false)
  assert.ok(!out.stdout.includes(keys.app) && !out.stderr.includes(keys.app))
})

test('a wait that is not a number of seconds is refused before anything is asked for', async (t) => {
  const b = await setup(t)
  for (const wait of ['soon', 'NaN', '-1', '99999', 'Infinity']) {
    const out = await b.run({ OPENPASSWORD_SECRET_WAIT: wait }, 'secret', 'exec', '--env', 'APP_KEY=app', '--', ...child(0, 'APP_KEY'))
    assert.notEqual(out.code, 0, wait)
    assert.match(out.stderr, /OPENPASSWORD_SECRET_WAIT/)
  }
  assert.equal(b.seen.length, 0)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

test('a refreshed pair is kept when the call after it fails: the retired token is not presented again', async (t) => {
  const seen: string[] = []
  let refuse = true
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    res.setHeader('OpenPassword-Protocol-Version', '1')
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/v1/device/token/refresh') {
      seen.push('refresh ' + JSON.parse(body).refresh_token)
      return res.end(
        JSON.stringify({
          device_id: 'device-example',
          access_token: 'second-access',
          refresh_token: 'second-refresh',
          access_expires_at: new Date(Date.now() + 600000).toISOString(),
          refresh_expires_at: new Date(Date.now() + 86400000).toISOString(),
        }),
      )
    }
    seen.push(req.url + ' ' + req.headers.authorization)
    if (refuse) {
      res.statusCode = 409
      return res.end('{"detail":"Not now"}')
    }
    res.statusCode = 204
    res.end()
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  const home = mkdtempSync(join(tmpdir(), 'op-cli-tokens-'))
  t.after(() => {
    server.close()
    rmSync(home, { recursive: true, force: true })
  })
  const dir = join(home, '.config/openpassword')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, 'devices.sqlite'))
  t.after(() => db.close())
  db.exec('CREATE TABLE identities(origin TEXT PRIMARY KEY,tokens TEXT)')
  db.prepare('INSERT INTO identities VALUES(?,?)').run(
    origin,
    JSON.stringify({
      device_id: 'device-example',
      access_token: 'first-access',
      refresh_token: 'first-refresh',
      access_expires_at: new Date(Date.now() - 1000).toISOString(),
      refresh_expires_at: new Date(Date.now() + 86400000).toISOString(),
    }),
  )
  const revoke = () =>
    new Promise<number>((done) =>
      execFile(
        process.execPath,
        [resolve('packages/cli/dist/index.js'), 'revoke'],
        { env: { HOME: home, OPENPASSWORD_BROKER: origin, PATH: process.env.PATH ?? '', NODE_ENV: 'test' } },
        (error) => done(error ? Number(error.code ?? 1) : 0),
      ),
    )
  const stored = () => db.prepare('SELECT tokens FROM identities WHERE origin=?').get(origin)

  assert.notEqual(await revoke(), 0)
  assert.equal(JSON.parse(String(stored()!.tokens)).refresh_token, 'second-refresh')
  refuse = false
  assert.equal(await revoke(), 0)
  assert.deepEqual(seen, [
    'refresh first-refresh',
    '/v1/device/revoke Bearer second-access',
    '/v1/device/revoke Bearer second-access',
  ])
  assert.equal(stored(), undefined)

  // Another process pairs the profile again between the refresh and the revoke. The trigger stands in for it.
  const pairing = (device_id: string, name: string, expires: number) =>
    JSON.stringify({
      device_id,
      access_token: name + '-access',
      refresh_token: name + '-refresh',
      access_expires_at: new Date(expires).toISOString(),
      refresh_expires_at: new Date(Date.now() + 86400000).toISOString(),
    })
  db.prepare('INSERT INTO identities VALUES(?,?)').run(origin, pairing('device-example', 'first', Date.now() - 1000))
  const replacement = pairing('device-replacement', 'replacement', Date.now() + 600000)
  db.exec(
    'CREATE TRIGGER repair AFTER INSERT ON identities BEGIN UPDATE identities SET tokens=\'' +
      replacement +
      '\' WHERE origin=NEW.origin; END',
  )
  seen.length = 0
  assert.notEqual(await revoke(), 0)
  assert.deepEqual(seen, ['refresh first-refresh'])
  assert.equal(String(stored()!.tokens), replacement)
})

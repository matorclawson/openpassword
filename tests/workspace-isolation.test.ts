import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { service } from '../server/service.ts'
import { digest } from '../server/store.ts'

// One workspace per zeo: each workspace shows only its own connections, computers and agent requests, and switching
// back shows them again. Synthetic names and keys only.
const origin = 'http://localhost:3000'
const version = { 'openpassword-protocol-version': '1' }

test('switching workspaces shows only that workspace’s connections, computers and agent requests', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-isolation-'))
  const api = service(dir, origin)
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const send = (url: string, payload?: object, headers: Record<string, string> = {}) =>
    api.inject({ method: payload ? 'POST' : 'GET', url, payload, headers: { ...version, ...headers } })
  const owner = {
    cookie: String(
      (await send('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') })).headers['set-cookie'],
    ).split(';')[0],
  }
  const switchTo = async (id: string) => assert.equal((await send('/admin/switch', { id }, owner)).statusCode, 200)
  // A computer enrolled in the current workspace, and a request signed with its key, as `openpassword` makes one.
  async function computer(label: string) {
    const { id, ticket } = (await send('/admin/hosts', { label }, owner)).json()
    const keys = generateKeyPairSync('ed25519')
    const enrolled = await send('/v1/hosts/enroll', { ticket, key: keys.publicKey.export({ format: 'jwk' }).x })
    assert.equal(enrolled.statusCode, 200, enrolled.body)
    return (url: string, payload: object) => {
      const time = String(Date.now()),
        nonce = randomBytes(16).toString('base64url')
      const fingerprint = digest(JSON.stringify([origin, 'POST', url, digest(''), digest(JSON.stringify(payload))]))
      const signature = sign(null, Buffer.from(['OpenPassword.host.1', id, time, nonce, fingerprint].join('.')), keys.privateKey)
      return send(url, payload, { 'openpassword-host': [id, time, nonce, signature.toString('base64url')].join('.') })
    }
  }
  const seen = async () => {
    const v = (await send('/admin/workspace', undefined, owner)).json()
    return {
      connections: v.connections.map((c: { label: string }) => c.label),
      computers: v.hosts.map((h: { label: string }) => h.label),
      requests: v.requests.map((q: { label: string; host: string }) => q.label + ' from ' + q.host),
    }
  }

  // The first workspace: a connection, a computer and a request from it.
  const home = 'default'
  const made = await send(
    '/admin/connections',
    { provider: 'openai', label: 'Home openai', external_identity: 'home@example.com', secret: 'synthetic-key' },
    owner,
  )
  assert.equal(made.statusCode, 200, made.body)
  const homeHost = await computer('home runner')
  assert.equal((await homeHost('/v1/device/authorizations', { device_name: 'home agent' })).statusCode, 200)
  const homeView = { connections: ['Home openai'], computers: ['home runner'], requests: ['home agent from home runner'] }
  assert.deepEqual(await seen(), homeView)

  // A second workspace starts empty, and what is made there stays there.
  const other = String((await send('/admin/workspaces', { label: 'Example zeo' }, owner)).json().id)
  await switchTo(other)
  assert.deepEqual(await seen(), { connections: [], computers: [], requests: [] })
  const otherHost = await computer('zeo runner')
  assert.equal((await otherHost('/v1/device/authorizations', { device_name: 'zeo agent' })).statusCode, 200)
  assert.deepEqual(await seen(), { connections: [], computers: ['zeo runner'], requests: ['zeo agent from zeo runner'] })

  // Back: the first workspace as it was, with nothing of the second.
  await switchTo(home)
  assert.deepEqual(await seen(), homeView)
})

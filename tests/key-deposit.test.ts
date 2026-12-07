// The built CLI reads one key from an env file and deposits it through the host signing socket; the key becomes a
// connection only when the owner approves the fingerprint, and it is never printed on the way.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { service } from '../server/service.ts'
import { authenticator } from './authenticator.ts'

const key = 'AIza-synthetic-test-key-0123456789'
const print = createHash('sha256').update(key).digest('hex').slice(0, 16)

test('a host deposits a key from an env file and the owner adds it by fingerprint', { timeout: 60000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-key-deposit-')),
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
  }
  const cli = (...args: string[]) =>
    spawn(process.execPath, ['packages/cli/dist/index.js', ...args], { env })
  async function run(args: string[], input = '') {
    const child = cli(...args)
    let out = '',
      error = ''
    child.stdout.on('data', (part) => (out += part))
    child.stderr.on('data', (part) => (error += part))
    const done = once(child, 'close')
    child.stdin.end(input)
    return { code: (await done)[0] as number, out, error }
  }
  const post = (url: string, payload: object, cookie = '') =>
    api.inject({ method: 'POST', url, payload, headers: { cookie } })
  const get = (url: string, cookie: string) => api.inject({ method: 'GET', url, headers: { cookie } })
  const cookie = String(
    (await post('/admin/login', { token: readFileSync(join(dir, 'operator.token'), 'utf8') }))
      .headers['set-cookie'],
  ).split(';')[0]

  // Without a host signature nothing is accepted.
  const unsigned = await api.inject({
    method: 'POST',
    url: '/v1/connections/deposits',
    payload: { provider: 'google_gemini', label: 'Images', external_identity: 'project-1', secret: key },
    headers: { 'openpassword-protocol-version': '1' },
  })
  assert.equal(unsigned.statusCode, 403)

  const { ticket } = (await post('/admin/hosts', { label: 'example runner' }, cookie)).json()
  assert.equal((await run(['host', 'connect'], ticket + '\n')).code, 0)
  const bridge = cli('host', 'serve')
  t.after(() => {
    bridge.kill()
  })
  await once(bridge.stderr, 'data')

  const file = join(dir, 'example.env')
  writeFileSync(
    file,
    [
      '# example',
      'OTHER_KEY=not-this-one',
      'export GEMINI_API_KEY="' + key + '"  # image key',
      'SPACED=has space',
      'TWICE=a',
      'TWICE=b',
    ].join('\n'),
  )
  const fingerprint = await run(['key', 'fingerprint', file, 'GEMINI_API_KEY'])
  assert.equal(fingerprint.code, 0, fingerprint.error)
  assert.equal(fingerprint.out.trim(), print)
  assert.notEqual((await run(['key', 'fingerprint', file, 'TWICE'])).code, 0)
  assert.notEqual((await run(['key', 'fingerprint', file, 'MISSING'])).code, 0)

  const deposit = (variable: string, provider = 'google_gemini') =>
    run(['key', 'deposit', provider, 'Images', 'project-1', file, variable])
  // A key with spaces, an unknown service, a gateway token and browser sign-in services are refused before anything
  // is stored.
  assert.notEqual((await deposit('SPACED')).code, 0)
  for (const provider of ['no_such_service', 'remote_gateway', 'google_workspace', 'notion', 'linkedin'])
    assert.notEqual((await deposit('GEMINI_API_KEY', provider)).code, 0, provider)

  const sent = await deposit('GEMINI_API_KEY')
  assert.equal(sent.code, 0, sent.error)
  assert.equal(sent.out.includes(key) || sent.error.includes(key), false)
  const made = JSON.parse(sent.out)
  assert.equal(made.state, 'open')
  assert.equal(made.fingerprint, print)
  assert.equal(made.url, origin + '/deposits/' + made.deposit_id)
  // The same key sent again is the same deposit; under another name or account ID it is refused, not merged.
  assert.equal(JSON.parse((await deposit('GEMINI_API_KEY')).out).deposit_id, made.deposit_id)
  for (const [label, identity] of [
    ['Other images', 'project-1'],
    ['Images', 'project-2'],
  ]) {
    const renamed = await run(['key', 'deposit', 'google_gemini', label, identity, file, 'GEMINI_API_KEY'])
    assert.notEqual(renamed.code, 0)
    assert.match(renamed.error, /another account name or ID/)
  }
  assert.equal((await get('/admin/deposits/' + made.deposit_id, cookie)).json().label, 'Images')

  const shown = await get('/admin/deposits/' + made.deposit_id, cookie)
  assert.equal(shown.statusCode, 200)
  assert.equal(shown.body.includes(key), false)
  assert.equal(shown.json().fingerprint, print)
  assert.equal(shown.json().host.label, 'example runner')
  const workspace = (await get('/admin/workspace', cookie)).json()
  assert.deepEqual(
    workspace.deposits.map((d: { id: string }) => d.id),
    [made.deposit_id],
  )
  assert.equal(JSON.stringify(workspace).includes(key), false)

  // An owner with no passkey cannot add a deposited key at all.
  const bare = await post('/admin/deposits/' + made.deposit_id + '/approve', { shown_fingerprint: print }, cookie)
  assert.equal(bare.statusCode, 403, bare.body)
  assert.match(bare.body, /passkey/)

  const db = new DatabaseSync(join(dir, 'vault.sqlite'))
  t.after(() => db.close())
  const passkey = authenticator('example-credential', origin)
  db.prepare('INSERT INTO passkeys VALUES(?,?,?,?,?,?)').run(passkey.id, 'owner', 'handle', passkey.cose, 0, 'fixture')
  // Every console change now asks for the passkey; this answers once and sends the change again with the proof.
  async function admin(url: string, payload: object) {
    const asked = await post(url, payload, cookie)
    if (asked.statusCode !== 428) return asked
    const { id, options } = asked.json().approval
    const proof = await post('/profile/passkeys/approve', { id, response: passkey.assert(options.challenge) }, cookie)
    assert.equal(proof.statusCode, 200, proof.body)
    return api.inject({
      method: 'POST',
      url,
      payload,
      headers: { cookie, 'openpassword-approval': String(proof.json().proof) },
    })
  }

  const waiting = cli('key', 'deposit', 'google_gemini', 'Images', 'project-1', file, 'GEMINI_API_KEY', '--wait')
  let waited = '',
    waitError = ''
  t.after(() => {
    waiting.kill()
  })
  waiting.stderr.on('data', (part) => (waitError += part))
  const finished = once(waiting, 'close')
  // The approval comes only once this run has found the open deposit: sent after it, the key would be a new deposit.
  // A run that ends or fails before saying so fails the test with what it printed.
  const found = new Promise<void>((resolve, reject) => {
    waiting.stdout.on('data', (part) => {
      waited += part
      if (waited.includes('\n')) resolve()
    })
    waiting.once('error', reject)
    waiting.once('close', (code) =>
      reject(Error('The waiting run ended with ' + code + ' before finding the deposit: ' + waitError)),
    )
  })
  waiting.stdin.end()
  await found
  assert.equal(JSON.parse(waited.split('\n')[0]).deposit_id, made.deposit_id)

  const wrong = await admin('/admin/deposits/' + made.deposit_id + '/approve', { shown_fingerprint: '0000000000000000' })
  assert.equal(wrong.statusCode, 409)
  const approved = await admin('/admin/deposits/' + made.deposit_id + '/approve', { shown_fingerprint: print })
  assert.equal(approved.statusCode, 200, approved.body)
  const connection = approved.json().connection_id
  assert.match(connection, /^con_/)
  assert.equal((await finished)[0], 0)
  const last = JSON.parse(waited.trim().split('\n').at(-1)!)
  assert.equal(last.state, 'approved')
  assert.equal(last.connection_id, connection)
  const stored = (id: string) =>
    String(db.prepare('SELECT value FROM connection_deposits WHERE id=?').get(id)?.value)
  assert.equal(stored(made.deposit_id), '')

  const after = (await get('/admin/workspace', cookie)).json()
  const added = after.connections.find((c: { id: string }) => c.id === connection)
  assert.equal(added.provider, 'google_gemini')
  assert.equal(added.label, 'Images')
  assert.equal(added.identity, 'project-1')
  assert.deepEqual(after.deposits, [])
  // Decided once.
  assert.equal(
    (await admin('/admin/deposits/' + made.deposit_id + '/approve', { shown_fingerprint: print })).statusCode,
    409,
  )

  // A refused deposit adds nothing, and its sealed key is gone.
  writeFileSync(join(dir, 'second.env'), 'KIT_KEY=kit-synthetic-key\n')
  const second = await run(['key', 'deposit', 'kit', 'Newsletter', 'kit-1', join(dir, 'second.env'), 'KIT_KEY'])
  assert.equal(second.code, 0, second.error)
  const secondId = JSON.parse(second.out).deposit_id
  assert.notEqual(stored(secondId), '')
  const refused = await admin('/admin/deposits/' + secondId + '/refuse', {})
  assert.equal(refused.statusCode, 200, refused.body)
  assert.equal(stored(secondId), '')

  // The key can come alone on stdin instead, whole even when it is not plain ASCII.
  const unicode = 'sk-synth\u00e9tique-\u00fc-\u{1F511}'
  const piped = await run(['key', 'deposit', 'openai', 'Models', 'org-1', '--stdin'], unicode + '\n')
  assert.equal(piped.code, 0, piped.error)
  const pipedId = JSON.parse(piped.out).deposit_id
  assert.equal(
    JSON.parse(piped.out).fingerprint,
    createHash('sha256').update(unicode).digest('hex').slice(0, 16),
  )
  assert.notEqual(
    (await run(['key', 'deposit', 'openai', 'Models', 'org-1', '--stdin'], 'one\ntwo\n')).code,
    0,
  )
  // An expired deposit loses its sealed key without anyone acting on it, and cannot be added.
  db.prepare('UPDATE connection_deposits SET expires=? WHERE id=?').run(Date.now() - 1, pipedId)
  assert.equal((await get('/admin/deposits/' + pipedId, cookie)).json().state, 'expired')
  assert.equal(stored(pipedId), '')
  const late = await admin('/admin/deposits/' + pipedId + '/approve', {
    shown_fingerprint: JSON.parse(piped.out).fingerprint,
  })
  assert.equal(late.statusCode, 409)

  // A key for a service with no operations is kept, and nothing can be granted on it.
  const kept = await run(
    ['key', 'deposit', 'stored_secret', 'Speech service', 'speech-1', '--stdin'],
    'speech-synthetic-key\n',
  )
  assert.equal(kept.code, 0, kept.error)
  const keptAdded = await admin('/admin/deposits/' + JSON.parse(kept.out).deposit_id + '/approve', {
    shown_fingerprint: JSON.parse(kept.out).fingerprint,
  })
  assert.equal(keptAdded.statusCode, 200, keptAdded.body)
  const grant = await admin('/admin/grants', {
    label: 'reader',
    connection_id: keptAdded.json().connection_id,
    operations: ['stored_secret.read'],
    hours: 1,
  })
  assert.notEqual(grant.statusCode, 200)
  const final = (await get('/admin/workspace', cookie)).json()
  assert.equal(final.connections.some((c: { provider: string }) => c.provider === 'kit'), false)
})

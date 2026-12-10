import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto'
import { service } from '../server/service.ts'
import { authenticator } from './authenticator.ts'

const origin = 'http://localhost:3000'
const purpose = 'pomar.result/v1'
const op = 'signing.sign'
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex')
const fixture = (n: string) => readFileSync(join(import.meta.dirname, 'fixtures/pomar-result', n))
const document = fixture('valid/05-real-manager-output-unsigned-dev.json')

async function broker(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'op-sign-'))
  const api = service(dir, origin)
  t.after(async () => {
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const answers: string[] = []
  const made = authenticator('example-credential')
  const send = async (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
    headers: Record<string, string> = {},
  ) => {
    let res = await api.inject({ method, url, payload, headers })
    if (res.statusCode === 428) {
      const { id, options } = res.json().approval
      const proof = await api.inject({
        method: 'POST',
        url: '/profile/passkeys/approve',
        payload: { id, response: made.assert(options.challenge) },
        headers: { cookie: headers.cookie ?? '' },
      })
      assert.equal(proof.statusCode, 200, proof.body)
      res = await api.inject({
        method,
        url,
        payload,
        headers: { ...headers, 'openpassword-approval': String(proof.json().proof) },
      })
    }
    answers.push(res.body)
    return res
  }
  const login = await send('POST', '/admin/login', {
    token: readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith('.token'))!), 'utf8'),
  })
  const h = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  const dbFile = join(dir, 'vault.sqlite')
  const dbRun = (sql: string, ...args: (string | number | Uint8Array)[]) => {
    const db = new DatabaseSync(dbFile)
    db.prepare(sql).run(...args)
    db.close()
  }
  const dbAll = (sql: string) => {
    const db = new DatabaseSync(dbFile)
    const rows = db.prepare(sql).all()
    db.close()
    return rows
  }
  dbRun('INSERT INTO passkeys VALUES(?,?,?,?,?,?)', made.id, 'owner', 'handle', made.cose, 0, 'fixture')
  const key = async () => (await send('POST', '/admin/signing-keys', { label: 'Pomar results', purpose }, h)).json()
  const setState = (conn: string, state: string) => send('POST', '/admin/signing-keys/' + conn + '/state', { state }, h)
  // A computer holding its own key, enrolled after the grants exist (a workspace with a computer refuses a grant without one).
  const pair = generateKeyPairSync('ed25519')
  const hostId = 'host-' + randomBytes(4).toString('hex')
  const toBind: string[] = []
  const grantFor = async (connection_id: string, operations: string[], bind: boolean, draft_limit?: number) => {
    const res = await send(
      'POST',
      '/admin/grants',
      { label: 'Signer', connection_id, operations, hours: 1, ...(draft_limit ? { draft_limit } : {}) },
      h,
    )
    assert.equal(res.statusCode, 200, res.body)
    if (bind) toBind.push(res.json().device_id)
    return { id: String(res.json().device_id), token: String(res.json().access_token) }
  }
  const bindAll = () => {
    if (!toBind.length) return
    const row = dbAll("SELECT tenant FROM connections LIMIT 1")[0] as { tenant: string }
    dbRun('INSERT OR IGNORE INTO cli_hosts VALUES(?,?,?,NULL,?,?,0)', hostId, row.tenant, 'Pomar manager', Date.now() + 1e9, String(pair.publicKey.export({ format: 'jwk' }).x))
    for (const id of toBind.splice(0)) dbRun('INSERT INTO host_grants VALUES(?,?)', id, hostId)
  }
  const call = async (token: string, connection_id: string, idempotency_key: string, args: object, proved = true) => {
    bindAll()
    const url = '/v1/operations/' + op + ':invoke'
    const payload = { connection_id, operation_id: op, arguments: args, idempotency_key }
    const authorization = 'Bearer ' + token
    const headers: Record<string, string> = { 'openpassword-protocol-version': '1', authorization }
    if (proved) {
      const time = String(Date.now()),
        nonce = randomBytes(16).toString('base64url'),
        fp = sha(JSON.stringify([origin, 'POST', url, sha(authorization), sha(JSON.stringify(payload))]))
      headers['openpassword-host'] = [
        hostId, time, nonce,
        sign(null, Buffer.from(['OpenPassword.host.1', hostId, time, nonce, fp].join('.')), pair.privateKey).toString('base64url'),
      ].join('.')
    }
    return api.inject({ method: 'POST', url, payload, headers })
  }
  const approve = (execution: string) => send('POST', '/admin/approvals/' + execution, { approve: true }, h)
  return { api, send, h, key, setState, grantFor, call, approve, answers, dbAll, dbRun }
}
const doc = (bytes: Buffer = document) => ({ document: bytes.toString('utf8') })

test('signing needs a computer, the signing key, and a document the rules accept; a refusal costs the owner nothing', async (t) => {
  const b = await broker(t)
  const k = await b.key()
  const unbound = await b.grantFor(k.connection_id, [op], false)
  const bound = await b.grantFor(k.connection_id, [op], true)
  // No computer, no proof.
  assert.equal((await b.call(unbound.token, k.connection_id, 'u', doc(), false)).statusCode, 403)
  assert.equal((await b.call(bound.token, k.connection_id, 'np', doc(), false)).statusCode, 403)
  // A key that has not been switched to signing does not sign.
  const pending = await b.call(bound.token, k.connection_id, 'pending', doc())
  assert.equal(pending.statusCode, 409, pending.body)
  assert.equal((await b.setState(k.connection_id, 'signing')).statusCode, 200)
  // Only {document}; bytes the rules refuse are refused before the owner is asked, and the refusal is an event.
  assert.equal((await b.call(bound.token, k.connection_id, 'extra', { ...doc(), digest: 'x' })).statusCode, 422)
  assert.equal((await b.call(bound.token, k.connection_id, 'digest', { document: sha(document) })).statusCode, 422)
  const bad = await b.call(bound.token, k.connection_id, 'bad', doc(fixture('malformed/04-wrong-schema.json')))
  assert.equal(bad.statusCode, 422, bad.body)
  assert.match(bad.body, /schema/)
  const events = JSON.stringify(b.dbAll('SELECT * FROM events'))
  assert.match(events, /Signing refused/)
  assert.match(events, new RegExp(sha(fixture('malformed/04-wrong-schema.json'))))
  assert.equal(b.dbAll("SELECT id FROM runs WHERE op='signing.sign'").length, 0)
})

test('an approved signing returns a signature that verifies on the exact bytes; a repeat returns the same one', async (t) => {
  const b = await broker(t)
  const k = await b.key()
  const g = await b.grantFor(k.connection_id, [op], true)
  await b.setState(k.connection_id, 'signing')
  const first = await b.call(g.token, k.connection_id, 'one', doc())
  assert.equal(first.statusCode, 200, first.body)
  assert.equal(first.json().status, 'approval_required')
  // The owner sees the key, the computer, and what the document says; the digest, not a copy of the bytes.
  const pending = (await b.send('GET', '/admin/workspace', undefined, b.h)).json().approvals.find(
    (x: { id: string }) => x.id === first.json().execution_id,
  )
  assert.equal(pending.preview.schema, 'signing-request/1')
  assert.equal(pending.preview.key_id, k.key_id)
  assert.equal(pending.preview.document_sha256, sha(document))
  assert.equal(pending.preview.attempt, 'spike-1')
  assert.equal(pending.preview.computer, 'Pomar manager')
  // A summary and the digest: not a copy of the document.
  assert.doesNotMatch(JSON.stringify(pending.preview), /package_set|rootfs_sha256/)
  assert.equal((await b.approve(first.json().execution_id)).statusCode, 200)
  const done = await b.call(g.token, k.connection_id, 'one', doc())
  assert.equal(done.statusCode, 200, done.body)
  const out = done.json()
  assert.equal(out.status, 'confirmed')
  assert.equal(out.result.key_id, k.key_id)
  assert.equal(out.result.document_sha256, sha(document))
  const pub = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: k.public_key } })
  // A stock ed25519 verifier accepts it over exactly the bytes sent, and not over any other.
  assert.equal(verify(null, document, pub, Buffer.from(out.result.signature, 'base64url')), true)
  assert.equal(verify(null, Buffer.concat([document, Buffer.from(' ')]), pub, Buffer.from(out.result.signature, 'base64url')), false)
  assert.equal((await b.call(g.token, k.connection_id, 'one', doc())).json().result.signature, out.result.signature)
  // The record names the key, the digest and the rules, never a key; the private half is in no answer.
  const events = JSON.stringify(b.dbAll('SELECT * FROM events'))
  assert.match(events, new RegExp('Signed \\(' + k.key_id + ', sha256:' + sha(document)))
  assert.match(events, /interim-1/)
  for (const body of b.answers) assert.doesNotMatch(body, /MC4CAQAwBQYDK2Vw|BEGIN [A-Z ]*PRIVATE|"d":"|pkcs8/)
})

test('a key that stops signing between the ask and the approval never signs', async (t) => {
  const b = await broker(t)
  const k = await b.key()
  const g = await b.grantFor(k.connection_id, [op], true)
  await b.setState(k.connection_id, 'signing')
  const asked = (await b.call(g.token, k.connection_id, 'late', doc())).json()
  assert.equal(asked.status, 'approval_required')
  await b.approve(asked.execution_id)
  // Rotation: a new key takes over, so this one is verify-only before the approved call comes back.
  const next = await b.key()
  assert.equal((await b.setState(next.connection_id, 'signing')).statusCode, 200)
  const late = await b.call(g.token, k.connection_id, 'late', doc())
  assert.notEqual(late.statusCode, 200, late.body)
  assert.doesNotMatch(late.body, /signature/)
})

test('a daily allowance is off unless the owner sets it; within it signing goes out unasked and each is an event', async (t) => {
  const b = await broker(t)
  const k = await b.key()
  const plain = await b.grantFor(k.connection_id, [op], true)
  const limited = await b.grantFor(k.connection_id, [op], true, 2)
  await b.setState(k.connection_id, 'signing')
  assert.equal((await b.call(plain.token, k.connection_id, 'p', doc())).json().status, 'approval_required')
  const one = await b.call(limited.token, k.connection_id, 'l1', doc())
  assert.equal(one.json().status, 'confirmed', one.body)
  assert.equal((await b.call(limited.token, k.connection_id, 'l2', doc())).json().status, 'confirmed')
  assert.equal((await b.call(limited.token, k.connection_id, 'l3', doc())).json().status, 'approval_required')
  const events = JSON.stringify(b.dbAll('SELECT * FROM events'))
  assert.equal((events.match(/Signing sent without asking/g) ?? []).length, 2)
  assert.equal((events.match(/Signed \(/g) ?? []).length, 2)
})

test('a signing repeated after its connection changed is refused and the refusal is an event by digest', async (t) => {
  const b = await broker(t)
  const k = await b.key()
  const g = await b.grantFor(k.connection_id, [op], true)
  await b.setState(k.connection_id, 'signing')
  const asked = (await b.call(g.token, k.connection_id, 'moved', doc())).json()
  assert.equal(asked.status, 'approval_required')
  await b.approve(asked.execution_id)
  b.dbRun('UPDATE connections SET revision=revision+1 WHERE id=?', k.connection_id)
  const late = await b.call(g.token, k.connection_id, 'moved', doc())
  assert.equal(late.statusCode, 400, late.body)
  assert.doesNotMatch(late.body, /signature/)
  const events = JSON.stringify(b.dbAll('SELECT * FROM events'))
  assert.match(events, /Signing refused[^"]*the connection changed/)
  assert.match(events, new RegExp(sha(document)))
})

test('a computer revoked after the owner approved gets no signature on the repeat (refused at the host proof)', async (t) => {
  const b = await broker(t)
  const k = await b.key()
  const g = await b.grantFor(k.connection_id, [op], true)
  await b.setState(k.connection_id, 'signing')
  const asked = (await b.call(g.token, k.connection_id, 'gone', doc())).json()
  assert.equal(asked.status, 'approval_required')
  await b.approve(asked.execution_id)
  b.dbRun('UPDATE cli_hosts SET revoked=1')
  const late = await b.call(g.token, k.connection_id, 'gone', doc())
  assert.notEqual(late.statusCode, 200, late.body)
  assert.doesNotMatch(late.body, /signature/)
})

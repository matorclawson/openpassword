// The real transport, over TLS on this machine: what a call's body looks like to the server that receives it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pinnedFetch } from '../server/egress.ts'

test('a body arrives whole under every method that may carry one', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'op-tls-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=api.example.test', '-keyout', join(dir, 'key'), '-out', join(dir, 'cert')], { stdio: 'ignore' })
  const server = createServer({ key: readFileSync(join(dir, 'key')), cert: readFileSync(join(dir, 'cert')) }, (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => res.end(req.method + ' ' + Buffer.concat(chunks).toString()))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => void server.close())
  // The certificate above signs itself; this file is its own process, and the check is restored after.
  const checked = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
  t.after(() => {
    if (checked === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = checked
  })
  const send = pinnedFetch({ address: '127.0.0.1', family: 4 })
  const url = 'https://api.example.test:' + (server.address() as AddressInfo).port + '/x'
  const body = '{"name":"é"}'
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
    assert.equal(await (await send(url, { method, body })).text(), method + ' ' + body)
  assert.equal(await (await send(url, { method: 'DELETE' })).text(), 'DELETE ')
})

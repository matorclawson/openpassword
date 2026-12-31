// Independent Node verification of the Rust offline witness wire format.
import { strict as assert } from 'node:assert'
import { createHash, generateKeyPairSync, randomBytes, verify } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const dir=mkdtempSync(join(tmpdir(),'witness-'))
try {
  const {publicKey,privateKey}=generateKeyPairSync('ed25519')
  const scope={workspace:'fixture',item:'signer',version:2,origin:'https://example.test',host:[...randomBytes(32)],agent:[...randomBytes(32)]}
  const id=randomBytes(32).toString('base64url')
  const data=randomBytes(4096)
  const hash=createHash('sha256').update(data).digest()
  writeFileSync(join(dir,'scope'),JSON.stringify(scope))
  writeFileSync(join(dir,'artifact'),data)
  const run=()=>spawnSync(process.argv[2] || 'native/target/debug/openpassword',['release-witness',join(dir,'scope'),id,join(dir,'artifact'),hash.toString('hex')],{input:privateKey.export({format:'pem',type:'pkcs8'})})
  const result=run()
  assert.equal(result.status,0)
  const receipt=JSON.parse(result.stdout.toString())
  assert.equal(receipt.sha256,hash.toString('hex'))
  const bytes=Buffer.from(JSON.stringify(['op.cap.witness.v1','release_sign',scope,id,hash.toString('base64url')]))
  assert.ok(verify(null,bytes,publicKey,Buffer.from(receipt.witness_signature,'base64url')))
  writeFileSync(join(dir,'artifact'),randomBytes(4096))
  const changed=run()
  assert.equal(changed.status,1)
  assert.equal(changed.stdout.length,0)
  console.log('PASS: cross-runtime operator witness and changed artifact rejection')
}finally{rmSync(dir,{recursive:true,force:true})}

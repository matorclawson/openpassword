import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { published } from '../scripts/homebrew-formula.ts'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const cli = Buffer.from("#!/usr/bin/env node\nconsole.log('OpenPassword CLI 0.6.0 · protocol 1')\n")

// A `gh` that downloads the two assets of a release.
const release = (served: Buffer) => (args: string[]) => {
  const dir = args[args.indexOf('--dir') + 1]
  writeFileSync(join(dir, 'openpassword-cli-v0.6.0.cjs'), served)
  writeFileSync(join(dir, 'openpassword-cli-v0.6.0.sig'), sign(null, cli, privateKey))
  return ''
}

test('the formula pins the signed CLI of a published release', () => {
  const text = published('0.6.0', publicKey, release(cli))
  assert.match(text, /^class Openpassword < Formula\n/)
  assert.ok(text.includes('releases/download/v0.6.0/openpassword-cli-v0.6.0.cjs"'))
  assert.ok(text.includes('sha256 "' + createHash('sha256').update(cli).digest('hex') + '"'))
})

test('no formula for a CLI the release key did not sign, or for a version that is not one', () => {
  assert.throws(() => published('0.6.0', publicKey, release(Buffer.from('other'))), /did not sign/)
  assert.throws(() => published('0.6.0', generateKeyPairSync('ed25519').publicKey, release(cli)), /did not sign/)
  assert.throws(() => published('0.6.0; rm', publicKey, release(cli)), /three numbers/)
})

test('no formula puts a signed CLI under another version', () => {
  // The release at v0.6.1 serves the validly signed CLI of 0.6.0 under its own file names.
  const renamed = (args: string[]) => {
    const dir = args[args.indexOf('--dir') + 1]
    writeFileSync(join(dir, 'openpassword-cli-v0.6.1.cjs'), cli)
    writeFileSync(join(dir, 'openpassword-cli-v0.6.1.sig'), sign(null, cli, privateKey))
    return ''
  }
  assert.throws(() => published('0.6.1', publicKey, renamed), /not version 0\.6\.1/)
})

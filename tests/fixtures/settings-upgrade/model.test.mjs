import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { upgradeFixture } from './model.mjs'

function fixture() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const archive = Buffer.from('synthetic release')
  const manifest = Buffer.from(JSON.stringify({ version: '1.2.3', sha256: createHash('sha256').update(archive).digest('hex') }))
  const effects = []
  const helper = {
    async backup() { effects.push('backup'); return true },
    async activate() { effects.push('activate') },
    async health() { effects.push('health'); return { ok: true, version: '1.2.3' } },
    async recover() { effects.push('recover'); return true },
  }
  return { args: { owner: true, csrf: true, confirmed: true, manifest, signature: sign(null, manifest, privateKey), key: publicKey, archive, helper }, effects }
}
test('signed synthetic artifact reaches matching health', async () => {
  const { args, effects } = fixture()
  assert.equal(await upgradeFixture(args), 'complete')
  assert.deepEqual(effects, ['backup', 'activate', 'health'])
})
test('authorization, signature and artifact failures have no helper effects', async () => {
  for (const change of [{ owner: false }, { csrf: false }, { confirmed: false }, { signature: Buffer.alloc(64) }, { archive: Buffer.from('changed') }]) {
    const { args, effects } = fixture()
    assert.equal(await upgradeFixture({ ...args, ...change }), 'refused')
    assert.deepEqual(effects, [])
  }
})
test('failed health or wrong version invokes fixture recovery; uncertainty fences', async () => {
  for (const health of [{ ok: false, version: '1.2.3' }, { ok: true, version: '1.2.4' }]) {
    const { args, effects } = fixture()
    args.helper.health = async () => health
    assert.equal(await upgradeFixture(args), 'recovered')
    assert.deepEqual(effects, ['backup', 'activate', 'recover'])
  }
  const { args } = fixture()
  args.helper.health = async () => ({ ok: false })
  args.helper.recover = async () => { throw Error('uncertain') }
  assert.equal(await upgradeFixture(args), 'fenced')
})
test('backup refusal prevents activation', async () => {
  const { args, effects } = fixture()
  args.helper.backup = async () => false
  assert.equal(await upgradeFixture(args), 'refused')
  assert.deepEqual(effects, [])
})

test('recovery must explicitly confirm success', async () => {
  const { args } = fixture()
  args.helper.health = async () => ({ ok: false })
  args.helper.recover = async () => undefined
  assert.equal(await upgradeFixture(args), 'fenced')
})

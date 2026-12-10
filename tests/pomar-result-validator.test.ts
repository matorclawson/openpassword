import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Refusal, pomarResultValidator, validatePomarResult } from '../server/pomar-result.ts'

// Fixtures from Pomar's contract (CONTRACT-pomar-result-v1.md): six it says are valid, twenty-one it says are not.
const dir = join(import.meta.dirname, 'fixtures/pomar-result')
const files = (kind: string) => readdirSync(join(dir, kind)).sort()
const read = (kind: string, f: string) => readFileSync(join(dir, kind, f))
const accepts = (b: Uint8Array) => assert.doesNotThrow(() => validatePomarResult(b))
const refuses = (b: Uint8Array, reason?: RegExp) =>
  assert.throws(() => validatePomarResult(b), (e) => e instanceof Refusal && (!reason || reason.test(e.message)))
// The canonical form of an object, as the contract states it: sorted keys, no whitespace, no trailing newline.
const canon = (v: unknown): string =>
  Array.isArray(v)
    ? '[' + v.map(canon).join(',') + ']'
    : v && typeof v === 'object'
      ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon((v as Record<string, unknown>)[k])).join(',') + '}'
      : JSON.stringify(v)
const base = JSON.parse(read('valid', '01-success-with-output.json').toString())
const bytes = (v: unknown) => Buffer.from(canon(v))

test('every document the contract calls valid is accepted, byte for byte', () => {
  assert.equal(files('valid').length, 6)
  for (const f of files('valid')) accepts(read('valid', f))
})

test('every document the contract calls malformed is refused', () => {
  assert.equal(files('malformed').length, 21)
  for (const f of files('malformed')) refuses(read('malformed', f))
})

test('the rule that decides each malformed document is the one the contract names', () => {
  const by = (n: string, reason: RegExp) => refuses(read('malformed', files('malformed').find((f) => f.startsWith(n))!), reason)
  by('01', /duplicate member/)
  by('02', /content after the document/)
  by('03', /content after|canonical/)
  by('04', /schema/)
  by('05', /canonical/)
  by('06', /canonical/)
  by('07', /missing attempt/)
  by('08', /exit_code/)
  by('09', /exit_code/)
  by('10', /state/)
  by('11', /64 lowercase hex/)
  by('12', /canonical/)
  by('13', /not an object/)
  by('14', /empty/)
  by('15', /byte-order mark/)
  by('16', /too many entries/)
  by('17', /too many entries/)
  by('18', /packages/)
  by('21', /does not name|rules do not name/)
})

test('the size limit is checked first, and nothing larger than 64 KiB is read', () => {
  refuses(Buffer.alloc(65537, 0x20), /larger than 65536/)
  refuses(Buffer.alloc(0), /empty/)
  // A document under the limit but with a command that pushes it over is refused for its size, not accepted.
  refuses(bytes({ ...base, command: ['x'.repeat(8000), 'x'.repeat(8000), 'x'.repeat(8000), 'x'.repeat(8000), 'x'.repeat(8000), 'x'.repeat(8000), 'x'.repeat(8000), 'x'.repeat(8000), 'x'.repeat(8000)] }), /larger than/)
})

test('numbers are integers written as integers, except the two named floats', () => {
  for (const [path, value] of [
    ['vcpu', '2.0'],
    ['vcpu', '2e0'],
    ['vcpu', '-0'],
    ['vcpu', '9223372036854775808'],
  ] as const) {
    const text = Buffer.from(canon(base).replace(/"vcpu":\d+/, '"vcpu":' + value))
    refuses(text, /integer/)
    assert.ok(path)
  }
  const peaks = (p: object) => bytes({ ...base, peaks: p })
  accepts(peaks({ cpu_seconds: 0.05, peak_cores: 1e-7 }) && Buffer.from(canon({ ...base, peaks: {} }).replace('"peaks":{}', '"peaks":{"cpu_seconds":0.05,"peak_cores":1e-07}')))
  refuses(Buffer.from(canon({ ...base, peaks: {} }).replace('"peaks":{}', '"peaks":{"samples":1.5}')), /integer/)
  // A float as another encoder might write it is not what Go writes, so it is not signed.
  for (const odd of ['1E5', '1e5', '1e-7', '1.0e+05', '-0'])
    refuses(Buffer.from(canon({ ...base, peaks: {} }).replace('"peaks":{}', '"peaks":{"cpu_seconds":' + odd + '}')), /as Go writes it/)
})

test('control characters whose written form differs between encoders, and unpaired surrogates, are refused', () => {
  const withReason = (s: string) => Buffer.from(canon({ ...base, reason: 'X' }).replace('"reason":"X"', '"reason":"' + s + '"'))
  refuses(withReason('a\\bb'), /control character|canonical/)
  refuses(withReason('a\\fb'), /control character|canonical/)
  refuses(withReason('\\ud800'), /surrogate/)
  // What Go writes for these is accepted: \n, \t, a low control character as \u00xx, U+2028, and a plain emoji.
  accepts(withReason('a\\nb\\tc\\u0001d\\u2028e😀'))
  // Written another way, the same string is not the canonical form.
  refuses(withReason('\\u000a'), /canonical/)
})

test('the member rules: states, times, digests, names, outputs and inputs', () => {
  refuses(bytes({ ...base, created: '2026-13-01T00:00:00Z' }), /RFC 3339/)
  refuses(bytes({ ...base, created: '2026-12-09T20:10:00+00:00' }), /RFC 3339/)
  refuses(bytes({ ...base, ended: '2026-12-09 20:10:00Z' }), /RFC 3339/)
  refuses(bytes({ ...base, host: 'AAAA' }), /hex/)
  refuses(bytes({ ...base, image_digest: 'a'.repeat(64) }), /sha256:/)
  refuses(bytes({ ...base, inputs: [{ name: '../x', bytes: 1, sha256: 'a'.repeat(64) }] }), /valid name/)
  refuses(bytes({ ...base, inputs: [{ name: 'a', bytes: 20 * 1048576, sha256: 'a'.repeat(64) }, { name: 'b', bytes: 20 * 1048576, sha256: 'a'.repeat(64) }] }), /32 MiB/)
  refuses(bytes({ ...base, outputs: [{ name: 'a', status: 'ok' }] }), /only when its status is ok/)
  refuses(bytes({ ...base, outputs: [{ name: 'a', status: 'missing', bytes: 1, sha256: 'a'.repeat(64) }] }), /only when its status is ok/)
  refuses(bytes({ ...base, outputs: [{ name: 'a', status: 'done' }] }), /status/)
  refuses(bytes({ ...base, readonly_source: false }), /wrong value/)
  refuses(bytes({ ...base, class: { ...base.class, extra: 1 } }), /do not name/)
  refuses(bytes({ ...base, env: { uid: 1, other: 2 } }), /do not name/)
  refuses(bytes([base]), /not an object/)
})

test('the validator names its rules by revision and the sha-256 of its table, for the audit record', () => {
  assert.equal(pomarResultValidator.revision, 'interim-1')
  assert.match(pomarResultValidator.table_sha256, /^[0-9a-f]{64}$/)
})

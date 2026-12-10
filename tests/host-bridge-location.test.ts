import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkBridgeLocation } from '../packages/cli/host.ts'

// A directory the way an owner might have left it. mkdtemp makes it 0700 and ours; the tests change the mode.
function place(t: { after: (fn: () => void) => void }, mode: number) {
  const dir = mkdtempSync(join(tmpdir(), 'op-bridge-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  chmodSync(dir, mode)
  return join(dir, 'host.sock')
}
const refused = (fn: () => void, pattern: RegExp) => assert.throws(fn, pattern)

test('the default asks for a directory only this account can open', (t) => {
  checkBridgeLocation(place(t, 0o700))
  for (const mode of [0o750, 0o770, 0o705, 0o755, 0o777, 0o710])
    refused(() => checkBridgeLocation(place(t, mode)), /must be mode 0700/)
})

test('a directory owned by another account is refused, with or without group access', (t) => {
  const socket = place(t, 0o700),
    uid = process.getuid!()
  refused(() => checkBridgeLocation(socket, false, uid + 1), /owned by the account that runs the bridge/)
  refused(() => checkBridgeLocation(socket, true, uid + 1), /owned by the account that runs the bridge/)
})

test('group access lets a group in and nobody else', (t) => {
  for (const mode of [0o700, 0o750, 0o770]) checkBridgeLocation(place(t, mode), true)
  for (const mode of [0o705, 0o707, 0o755, 0o777]) refused(() => checkBridgeLocation(place(t, mode), true), /closed to other accounts/)
})

test('a missing directory or a file in its place is refused', (t) => {
  const socket = place(t, 0o700)
  refused(() => checkBridgeLocation(join(socket, '..', 'nowhere', 'host.sock')), /does not exist/)
  const file = join(socket, '..', 'plain')
  writeFileSync(file, '')
  refused(() => checkBridgeLocation(join(file, 'host.sock')), /not a directory|does not exist/)
})

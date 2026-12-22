import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFileSync } from 'node:fs'

const version = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version
const run = (arg: string) =>
  promisify(execFile)(process.execPath, ['--import', 'tsx', 'packages/cli/index.ts', arg], {
    env: { ...process.env, OPENPASSWORD_BROKER: 'http://127.0.0.1:1' },
  })

// An operator reads the installed release without a broker, a sign-in or a network.
for (const arg of ['version', '--version', '-V']) {
  test(`openpassword ${arg} names the release offline`, async () => {
    const { stdout } = await run(arg)
    assert.equal(stdout.trim(), `OpenPassword CLI ${version} · protocol 1`)
  })
}

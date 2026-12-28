import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { personalPlace, places } from '../packages/client/paths.ts'
import { migratePaths } from '../packages/cli/migrate-paths.ts'
import { claimEngineOwner } from '../server/engines.ts'

function home(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'migrate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const put = (path: string, text: string) => {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
  writeFileSync(path, text, { mode: 0o600 })
}
const quiet = () => {}

for (const platform of ['darwin', 'linux'] as const)
  test('earlier state is used until moved, then found at the new place and through the old one: ' + platform, (t) => {
    const h = home(t),
      old = join(h, '.config/openpassword'),
      { all, state } = places(h, platform)
    assert.equal(personalPlace('cli', h, platform, quiet), all.cli.now, 'a new installation')
    put(join(old, 'devices.sqlite'), 'tokens')
    put(join(old, 'hosts/identity.json'), 'identity')
    put(join(old, 'openpassword-keeper/files.sqlite'), 'ledger')
    put(join(h, '.openpassword/master.key'), 'key')
    const said: string[] = []
    assert.equal(personalPlace('cli', h, platform, (line) => said.push(line)), old)
    assert.match(said[0], /migrate-paths/)

    const moved = migratePaths(h, {}, [], platform)
    assert.equal(moved.length, 4, moved.join('\n'))
    for (const [place, file, text] of [
      ['cli', 'devices.sqlite', 'tokens'],
      ['hosts', 'identity.json', 'identity'],
      ['keeper', 'files.sqlite', 'ledger'],
      ['server', 'master.key', 'key'],
    ] as const) {
      assert.equal(personalPlace(place, h, platform, quiet), all[place].now)
      for (const at of [all[place].now, all[place].earlier]) assert.equal(readFileSync(join(at, file), 'utf8'), text, at)
      assert.equal(statSync(join(all[place].now, file)).mode & 0o077, 0)
    }
    assert.ok(lstatSync(old).isSymbolicLink())
    assert.equal(readdirSync(join(state, 'backups')).length, 4)
    assert.deepEqual(migratePaths(h, {}, [], platform), ['Nothing to move.'])
  })

test('nothing moves while something uses the state, or when both places hold it', (t) => {
  const h = home(t),
    { all } = places(h)
  put(join(all.server.earlier, 'master.key'), 'key')
  put(join(all.cli.earlier, 'devices.sqlite'), 'tokens')
  for (const command of ['node /home/a/.local/bin/openpassword host serve', 'node /opt/openpassword-cli.cjs mcp'])
    assert.throws(() => migratePaths(h, {}, [command]), /Stop this first/)
  const lock = claimEngineOwner(all.server.earlier)
  assert.throws(() => migratePaths(h, {}, []), /server is running/)
  lock.close()
  put(join(all.cli.now, 'devices.sqlite'), 'other')
  assert.throws(() => migratePaths(h, {}, []), /both/)
  assert.throws(() => personalPlace('cli', h, process.platform, quiet), /both/)
  assert.ok(existsSync(join(all.server.earlier, 'master.key')) && !lstatSync(all.server.earlier).isSymbolicLink())
  // A place named by its variable is the operator's own and is left alone.
  rmSync(all.cli.now, { recursive: true })
  migratePaths(h, { OPENPASSWORD_HOME: all.server.earlier }, [])
  assert.ok(!lstatSync(all.server.earlier).isSymbolicLink())
})

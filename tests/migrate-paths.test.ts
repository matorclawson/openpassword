import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { migrationLock, personalPlace, places, releasePlaces } from '../packages/client/paths.ts'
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

    releasePlaces()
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
  for (const command of [
    'node /home/a/.local/bin/openpassword host serve',
    'node /opt/openpassword-cli.cjs mcp',
    'node packages/cli/dist/index.js host serve',
    'node dist/index.js secret keeper',
  ])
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

test('a lock held in any moved folder stops the move', (t) => {
  const h = home(t),
    { all } = places(h)
  put(join(all.keeper.earlier, 'files.sqlite'), '')
  const lock = new DatabaseSync(join(all.keeper.earlier, 'keeper.lock'))
  lock.exec('BEGIN EXCLUSIVE')
  assert.throws(() => migratePaths(h, {}, []), /keeper\.lock is in use/)
  lock.close()
  assert.equal(migratePaths(h, {}, []).length, 1)
})

test('a file opened before the move is still the live one after it', (t) => {
  const h = home(t),
    { all } = places(h)
  put(join(all.cli.earlier, 'log'), 'before')
  const open = openSync(join(all.cli.earlier, 'log'), 'a')
  migratePaths(h, {}, [])
  writeSync(open, ' after')
  closeSync(open)
  assert.equal(readFileSync(join(all.cli.now, 'log'), 'utf8'), 'before after')
})

test('a folder named by its variable inside the CLI place stays reachable under that name', (t) => {
  const h = home(t),
    { all } = places(h)
  put(join(all.cli.earlier, 'devices.sqlite'), '')
  put(join(all.keeper.earlier, 'ledger'), 'kept')
  migratePaths(h, { OPENPASSWORD_KEEPER_HOME: all.keeper.earlier }, [])
  assert.equal(readFileSync(join(all.keeper.earlier, 'ledger'), 'utf8'), 'kept')
})

test('a move that cannot finish leaves the one live copy where it was', (t) => {
  const h = home(t),
    { all, state } = places(h)
  put(join(all.server.earlier, 'master.key'), 'key')
  mkdirSync(join(state, 'backups'), { recursive: true })
  chmodSync(h, 0o500)
  try {
    assert.throws(() => migratePaths(h, {}, []), /was not moved/)
  } finally {
    chmodSync(h, 0o700)
  }
  assert.ok(!existsSync(all.server.now))
  assert.deepEqual(readdirSync(join(state, 'backups')), [])
  assert.equal(personalPlace('server', h, process.platform, quiet), all.server.earlier)
})

test('a relative link out of its folder is refused; one inside it keeps working', (t) => {
  const h = home(t),
    { all } = places(h)
  put(join(all.server.earlier, 'master.key'), 'key')
  put(join(h, 'elsewhere'), 'other')
  symlinkSync('../elsewhere', join(all.server.earlier, 'out'))
  assert.throws(() => migratePaths(h, {}, []), /relative link out of its folder/)
  rmSync(join(all.server.earlier, 'out'))
  symlinkSync('master.key', join(all.server.earlier, 'in'))
  migratePaths(h, {}, [])
  assert.equal(readFileSync(join(all.server.now, 'in'), 'utf8'), 'key')
})

test('a command that starts during a move waits for it, and a second move is refused', (t) => {
  const h = home(t),
    { all, state } = places(h)
  put(join(all.cli.earlier, 'devices.sqlite'), '')
  mkdirSync(state, { recursive: true })
  const lock = new DatabaseSync(migrationLock(state))
  lock.exec('BEGIN EXCLUSIVE')
  assert.throws(() => personalPlace('cli', h, process.platform, quiet, 0), /is moving the state/)
  assert.throws(() => migratePaths(h, {}, []), /is using the state/)
  lock.close()
  // A process that chose the earlier place holds the move off for as long as it lives.
  assert.equal(personalPlace('cli', h, process.platform, quiet, 0), all.cli.earlier)
  assert.throws(() => migratePaths(h, {}, []), /is using the state/)
  assert.ok(!lstatSync(all.cli.earlier).isSymbolicLink())
  releasePlaces()
  assert.equal(migratePaths(h, {}, []).length, 1)
})

test('a folder made again during the move is cleared if empty; otherwise both and the copy are kept', (t) => {
  for (const written of [false, true]) {
    const h = home(t),
      { all, state } = places(h)
    put(join(all.server.earlier, 'master.key'), 'key')
    let once = false
    const link: typeof symlinkSync = (target, path) => {
      if (!once) {
        once = true
        mkdirSync(join(String(path), 'made'), { recursive: true })
        if (written) writeFileSync(join(String(path), 'made', 'new'), 'new')
      }
      symlinkSync(target, path)
    }
    const move = () => migratePaths(h, {}, [], process.platform, link)
    if (!written) {
      move()
      assert.ok(lstatSync(all.server.earlier).isSymbolicLink())
      continue
    }
    assert.throws(move, /no link could be left/)
    const [backup] = readdirSync(join(state, 'backups'))
    for (const at of [all.server.now, join(state, 'backups', backup)])
      assert.equal(readFileSync(join(at, 'master.key'), 'utf8'), 'key')
    assert.equal(readFileSync(join(all.server.earlier, 'made/new'), 'utf8'), 'new')
  }
})

test('a link whose target is away is refused, not taken for no state', (t) => {
  const h = home(t),
    { all } = places(h),
    disk = join(h, 'disk')
  symlinkSync(disk, all.server.earlier)
  assert.throws(() => personalPlace('server', h, process.platform, quiet), /cannot be reached/)
  assert.throws(() => migratePaths(h, {}, []), /cannot be reached/)
  put(join(disk, 'master.key'), 'key')
  assert.equal(personalPlace('server', h, process.platform, quiet), all.server.earlier)
  releasePlaces()
  // The same for the link a move leaves: it only ever led to state, so a missing target is state that is away.
  mkdirSync(join(h, '.config'), { recursive: true })
  symlinkSync(all.cli.now, all.cli.earlier)
  for (const place of ['cli', 'hosts'] as const)
    assert.throws(() => personalPlace(place, h, process.platform, quiet), /cannot be reached/)
})

test('nothing is chosen half way through a move, and choosing the new place holds nothing', (t) => {
  const h = home(t),
    { all, state } = places(h)
  put(join(all.server.earlier, 'master.key'), 'key')
  const link: typeof symlinkSync = (target, path) => {
    // Renamed, not yet linked: the new place is the only one there is, and it may still be put back.
    assert.throws(() => personalPlace('server', h, process.platform, quiet, 0), /is moving the state/)
    symlinkSync(target, path)
  }
  migratePaths(h, {}, [], process.platform, link)
  assert.equal(personalPlace('server', h, process.platform, quiet), all.server.now)
  const lock = new DatabaseSync(migrationLock(state))
  lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE')
  lock.close()
})

test('a new place reached through a parent link with no target is refused before anything moves', (t) => {
  const h = home(t),
    { all } = places(h)
  put(join(all.cli.earlier, 'devices.sqlite'), '')
  symlinkSync(join(h, 'away'), join(h, '.config/ac.zeo'))
  assert.throws(() => migratePaths(h, {}, []), /cannot be reached/)
  assert.ok(!lstatSync(all.cli.earlier).isSymbolicLink())
})

test('running again after a move stopped between the rename and the link leaves the link', (t) => {
  const h = home(t),
    { all } = places(h)
  put(join(all.cli.earlier, 'devices.sqlite'), '')
  put(join(all.cli.earlier, 'hosts/identity.json'), 'identity')
  put(join(all.server.earlier, 'master.key'), 'key')
  migratePaths(h, {}, [])
  // As they would be had the process stopped right after each rename.
  unlinkSync(all.server.earlier)
  unlinkSync(all.cli.earlier)
  unlinkSync(join(all.cli.now, 'hosts'))
  const said = migratePaths(h, {}, [])
  assert.equal(said.length, 3, said.join('\n'))
  assert.equal(readFileSync(join(all.server.earlier, 'master.key'), 'utf8'), 'key')
  assert.equal(readFileSync(join(all.hosts.earlier, 'identity.json'), 'utf8'), 'identity')
  assert.deepEqual(migratePaths(h, {}, []), ['Nothing to move.'])
})

test('an empty folder made again at the old place gives way to the link; one with anything in it stays', (t) => {
  const h = home(t),
    { all } = places(h)
  put(join(all.server.earlier, 'master.key'), 'key')
  migratePaths(h, {}, [])
  unlinkSync(all.server.earlier)
  mkdirSync(join(all.server.earlier, 'engines'), { recursive: true })
  assert.match(migratePaths(h, {}, [])[0], /^Restored the link/)
  assert.equal(readFileSync(join(all.server.earlier, 'master.key'), 'utf8'), 'key')
  unlinkSync(all.server.earlier)
  mkdirSync(all.server.earlier)
  symlinkSync('/nowhere', join(all.server.earlier, 'kept'))
  assert.throws(() => migratePaths(h, {}, []), /both/)
  assert.ok(lstatSync(join(all.server.earlier, 'kept')).isSymbolicLink())
})

test('an old folder that cannot be read does not stop a move when its place is named', (t) => {
  const h = home(t),
    { all } = places(h)
  put(join(all.server.earlier, 'master.key'), 'key')
  migratePaths(h, {}, [])
  unlinkSync(all.server.earlier)
  mkdirSync(all.server.earlier, { mode: 0o000 })
  try {
    assert.deepEqual(migratePaths(h, { OPENPASSWORD_HOME: all.server.now }, []), ['Nothing to move.'])
  } finally {
    chmodSync(all.server.earlier, 0o700)
  }
})

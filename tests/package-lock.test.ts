import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// scripts/package.sh builds in one fixed directory. These run it far enough to take or be refused
// that directory, in a throwaway repository that holds nothing to build.
const script = fileURLToPath(new URL('../scripts/package.sh', import.meta.url))
const build = '/tmp/openpassword-release-build'
const lock = build + '.lock'
const skip =
  process.platform !== 'linux'
    ? 'releases are built on Linux only'
    : existsSync(build) && 'a build directory is already there'

test('a release build refuses while another holds the lock, and after a killed build', { skip }, async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'op-package-'))
  let made = false
  t.after(() => {
    rmSync(repo, { recursive: true, force: true })
    if (made) rmSync(build, { recursive: true, force: true })
  })
  mkdirSync(join(repo, 'scripts'))
  // The copy accepts whichever Node runs the tests; the release pin is not what is under test.
  const copy = readFileSync(script, 'utf8').replace(/^NODE_PIN=.*$/m, 'NODE_PIN=' + process.version)
  writeFileSync(join(repo, 'scripts/package.sh'), copy)
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo })
  writeFileSync(join(repo, 'package.json'), '{"version":"0.0.0"}\n')
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', 'script only')
  const run = () => spawnSync('bash', ['scripts/package.sh', 'HEAD'], { cwd: repo, encoding: 'utf8' })

  const holder = spawn('flock', ['-n', lock, 'sh', '-c', 'echo held; read line'], { stdio: ['pipe', 'pipe', 'inherit'] })
  const closed = once(holder, 'close')
  t.after(() => holder.stdin.end())
  await once(createInterface({ input: holder.stdout }), 'line')
  const busy = run()
  assert.equal(busy.status, 1)
  assert.match(busy.stderr, /another build holds/)
  assert.equal(existsSync(build), false)
  assert.equal(existsSync(join(repo, 'dist-release')), false)
  holder.stdin.end('\n')
  await closed

  mkdirSync(build, { mode: 0o700 })
  made = true
  writeFileSync(join(build, 'left-behind'), 'x')
  const stale = run()
  assert.equal(stale.status, 1)
  assert.match(stale.stderr, /left by a stopped build/)
  assert.equal(readFileSync(join(build, 'left-behind'), 'utf8'), 'x')
  assert.equal(existsSync(join(repo, 'dist-release')), false)
  rmSync(build, { recursive: true })
  made = false

  // With neither, it takes the directory, fails for want of anything to build, and lets both go.
  const free = run()
  assert.notEqual(free.status, 0)
  assert.doesNotMatch(free.stderr, /another build holds|left by a stopped build/)
  assert.match(free.stderr, /check-dependency-age/)
  assert.equal(existsSync(build), false)
  assert.equal(spawnSync('flock', ['-n', lock, 'true']).status, 0)
  assert.equal(existsSync(lock), true)
})

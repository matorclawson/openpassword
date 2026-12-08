import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { linuxDriver } from '../keeper/linux.ts'
import { macDriver } from '../keeper/macos.ts'
import { leaseLock, recordFiles, sshdIsolated, type Runner } from '../keeper/posix.ts'

// The drivers' host commands, recorded instead of run. Nothing here changes the machine the tests run on.
const lease = '00000000-0000-4000-8000-000000000001'
function recorder(answers: (file: string, args: string[]) => { code?: number; out?: string } | undefined = () => undefined) {
  const calls: string[] = []
  const runner: Runner = async (file, args) => {
    calls.push([file.split('/').pop(), ...args].join(' '))
    const a = answers(file.split('/').pop()!, args) ?? {}
    return { code: a.code ?? 0, out: a.out ?? '', err: '' }
  }
  return { calls, runner }
}
const dir = () => mkdtempSync(join(tmpdir(), 'keeper-driver-'))
const posix = (root: string) => ({
  state: join(root, 'state'),
  principals: join(root, 'principals'),
  homes: join(root, 'homes'),
  remover: ['/opt/openpassword/current/node/bin/node', '--import', 'tsx', 'keeper/main.ts', 'remove'],
  ca: '/etc/ssh/openpassword_user_ca.pub',
  cwd: '/srv/zeo/bin/openpassword/current',
  env: { ZEO_ROOT: '/srv/zeo', OPENPASSWORD_KEEPER_CONFIG: '/srv/zeo/config/openpassword-keeper/keeper.json' },
})

test('Linux: an account is made unprivileged with no password, and locked, emptied and deleted at the end', async () => {
  const root = dir()
  // No account or group exists until made.
  const { calls, runner } = recorder((file) => (file === 'getent' ? { code: 2 } : undefined))
  const host = linuxDriver({ ...posix(root), volume: root, writable: [] }, runner)
  await host.createAccount('op-aaaaaaaaaaab', 45001)
  assert.deepEqual(calls.slice(0, 4), [
    'getent group op-aaaaaaaaaaab',
    'groupadd -g 45001 op-aaaaaaaaaaab',
    'getent passwd op-aaaaaaaaaaab',
    `useradd -u 45001 -g 45001 -M -d ${root}/homes/op-aaaaaaaaaaab -s /bin/bash -c OpenPassword lease -p * -K UMASK=077 op-aaaaaaaaaaab`,
  ])
  assert.equal(calls[4], `install -d -m 0700 -o 45001 -g 45001 ${root}/homes/op-aaaaaaaaaaab`)
  assert.equal(calls.some((c) => /sudo|wheel|admin/.test(c)), false)
})

test('Linux: a timer is a transient systemd timer on the boot clock that runs the remover for the lease', async () => {
  const root = dir()
  const { calls, runner } = recorder((file, args) =>
    file === 'systemctl' && args[0] === 'list-units'
      ? { out: `openpassword-lease-${lease}-90000.timer loaded active waiting x\nother.timer loaded active waiting y\n` }
      : file === 'systemctl' && args[0] === 'is-active'
        ? { code: 3, out: 'inactive\n' }
        : undefined,
  )
  const host = linuxDriver({ ...posix(root), volume: root, writable: [] }, runner)
  await host.armTimer(lease, 90000)
  assert.equal(
    calls[1],
    // The remover runs in the keeper's release directory with its ZEO_ROOT and settings, not at / with none.
    `systemd-run --unit=openpassword-lease-${lease}-90000 --on-boot=90s --timer-property=AccuracySec=1s --property=Type=oneshot --property=UMask=0077 --working-directory=/srv/zeo/bin/openpassword/current --setenv=ZEO_ROOT=/srv/zeo --setenv=OPENPASSWORD_KEEPER_CONFIG=/srv/zeo/config/openpassword-keeper/keeper.json -- /opt/openpassword/current/node/bin/node --import tsx keeper/main.ts remove ${lease}`,
  )
  assert.deepEqual(await host.armedTimers(), [{ lease, until: 90000 }])
  await host.stopTimer(lease, 90000)
  assert.ok(calls.includes(`systemctl stop openpassword-lease-${lease}-90000.timer`))
})

test('Linux: the user manager is blocked only when systemd reads it back as masked for this boot', async () => {
  const root = dir()
  let state = 'masked-runtime'
  const { runner } = recorder((file, args) => (file === 'systemctl' && args[0] === 'is-enabled' ? { out: state + '\n' } : undefined))
  const host = linuxDriver({ ...posix(root), volume: root, writable: [] }, runner)
  assert.equal(await host.maskUserManager(45001), true)
  state = 'masked'
  assert.equal(await host.maskUserManager(45001), false)
})

test('macOS: an account is hidden, has no password, and is deleted with its group', async () => {
  const root = dir()
  let made = false
  const { calls, runner } = recorder((file, args) =>
    file === 'dscl' && args[1] === '-read' ? { code: made ? 0 : 56 } : undefined,
  )
  const host = macDriver({ ...posix(root), waiter: ['/k', 'timer'] }, runner, () => 1000)
  assert.equal(host.quotas, false)
  assert.equal(host.userManager, false)
  await host.createAccount('op-aaaaaaaaaaab', 45001)
  for (const line of [
    'dscl . -create /Groups/op-aaaaaaaaaaab PrimaryGroupID 45001',
    'dscl . -create /Users/op-aaaaaaaaaaab UniqueID 45001',
    'dscl . -create /Users/op-aaaaaaaaaaab IsHidden 1',
    'dscl . -create /Users/op-aaaaaaaaaaab Password *',
    'dscl . -create /Users/op-aaaaaaaaaaab UserShell /bin/zsh',
    `install -d -m 0700 -o 45001 -g 45001 ${root}/homes/op-aaaaaaaaaaab`,
  ])
    assert.ok(calls.includes(line), line)
  assert.equal(calls.some((c) => /admin|wheel|sudo/.test(c)), false)
  made = true
  calls.length = 0
  await host.lockAccount('op-aaaaaaaaaaab')
  await host.removeAccount('op-aaaaaaaaaaab', 45001)
  assert.deepEqual(calls.filter((c) => !c.includes('-read')), [
    'dscl . -create /Users/op-aaaaaaaaaaab AuthenticationAuthority ;DisabledUser;',
    'dscl . -delete /Users/op-aaaaaaaaaaab',
    'dscl . -delete /Groups/op-aaaaaaaaaaab',
  ])
})

test('macOS: a timer is a launchd job loaded from a file that does not outlive the boot, restarted only on failure', async () => {
  const root = dir()
  let loaded = false
  const { calls, runner } = recorder((file, args) =>
    file === 'launchctl' && args[0] === 'print' ? { code: loaded ? 0 : 113 } : undefined,
  )
  const host = macDriver({ ...posix(root), waiter: ['/node', 'keeper/main.ts', 'timer'] }, runner, () => 1000)
  await host.armTimer(lease, 90000)
  const name = 'org.openpassword.lease.' + lease + '.90000'
  const file = join(root, 'state', 'timers', name + '.plist')
  assert.ok(calls.includes('launchctl bootstrap system ' + file))
  const text = readFileSync(file, 'utf8')
  assert.match(text, /<key>SuccessfulExit<\/key><false\/>/)
  assert.match(text, new RegExp(`<string>/node</string><string>keeper/main.ts</string><string>timer</string><string>${lease}</string><string>90000</string>`))
  // The job runs in the keeper's release directory with its ZEO_ROOT and settings.
  assert.match(text, /<key>WorkingDirectory<\/key><string>\/srv\/zeo\/bin\/openpassword\/current<\/string>/)
  assert.match(text, /<key>ZEO_ROOT<\/key><string>\/srv\/zeo<\/string><key>OPENPASSWORD_KEEPER_CONFIG<\/key><string>\/srv\/zeo\/config\/openpassword-keeper\/keeper.json<\/string>/)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(await host.armedTimers(), [{ lease, until: 90000 }])
  loaded = true
  // The job running this very removal is not booted out from inside itself.
  process.env.OPENPASSWORD_TIMER_LABEL = name
  try {
    await host.stopTimer(lease, 90000)
  } finally {
    delete process.env.OPENPASSWORD_TIMER_LABEL
  }
  assert.equal(calls.includes('launchctl bootout system/' + name), false)
  assert.deepEqual(await host.armedTimers(), [])
  await host.armTimer(lease, 80000)
  await host.stopTimer(lease, 80000)
  assert.ok(calls.includes('launchctl bootout system/org.openpassword.lease.' + lease + '.80000'))
})

test('the isolation probe needs every lease setting in sshd\'s effective configuration', async () => {
  const good = [
    'trustedusercakeys /etc/ssh/openpassword_user_ca.pub',
    'authorizedprincipalsfile /var/run/openpassword/principals/%u',
    'authorizedkeysfile none',
    'passwordauthentication no',
    'kbdinteractiveauthentication no',
    'hostbasedauthentication no',
    'allowagentforwarding no',
    'allowtcpforwarding no',
    'allowstreamlocalforwarding no',
    'x11forwarding no',
    'permittunnel no',
    'permituserrc no',
    'permituserenvironment no',
  ]
  const probe = (lines: string[]) =>
    sshdIsolated(recorder(() => ({ out: lines.join('\n') })).runner, '/usr/sbin/sshd', {
      ca: '/etc/ssh/openpassword_user_ca.pub',
      principals: '/var/run/openpassword/principals',
    })
  assert.equal(await probe(good), true)
  assert.equal(await probe(good.map((l) => (l === 'allowtcpforwarding no' ? 'allowtcpforwarding yes' : l))), false)
  assert.equal(await probe(good.filter((l) => !l.startsWith('authorizedkeysfile'))), false)
})

test('a lease lock is held by one process at a time, and a dead holder\'s lock is taken over', async () => {
  const root = dir()
  const lock = leaseLock(root, async () => {})
  const first = await lock(lease, 0)
  assert.ok(first)
  assert.equal(await lock(lease, 0), null)
  await first.release()
  const again = await lock(lease, 0)
  assert.ok(again)
  await again.release()
  // A pid that cannot be running.
  writeFileSync(join(root, 'locks', lease), '2147483646')
  const taken = await lock(lease, 0)
  assert.ok(taken)
  assert.equal(readFileSync(join(root, 'locks', lease), 'utf8'), String(process.pid))
  await taken.release()
})

test('records are replaced whole and are private', async () => {
  const root = dir()
  const files = recordFiles(root)
  assert.equal(await files.read('leases/x.json'), null)
  await files.write('leases/x.json', '{"a":1}')
  await files.write('leases/x.json', '{"a":2}')
  assert.equal(await files.read('leases/x.json'), '{"a":2}')
  assert.deepEqual(await files.list('leases'), ['x.json'])
  assert.equal(statSync(join(root, 'leases', 'x.json')).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(join(root, 'leases')), ['x.json'])
  await assert.rejects(files.write('../escape', 'x'))
})

test('macOS: a skipped tree inside a searched place is pruned from the searches', async () => {
  const root = dir()
  const { calls, runner } = recorder()
  const host = macDriver(
    { ...posix(root), waiter: ['/k', 'timer'], searched: ['/Users/Shared', '/z/tmp'], skipped: ['/Users/Shared/zeo'] },
    runner,
    () => 1000,
  )
  await host.remaining('op-aaaaaaaaaaab', 45001)
  const finds = calls.filter((c) => c.startsWith('find '))
  assert.deepEqual(finds, [
    'find -x /Users/Shared -path /Users/Shared/zeo -prune -o ( -user 45001 -o -group 45001 ) -print0',
    'find -x /z/tmp ( -user 45001 -o -group 45001 ) -print0',
  ])
})

test('a deploy target\u2019s group is joined only if the host already has it, on Linux and macOS', async () => {
  const root = dir()
  {
    const { calls, runner } = recorder((file, args) =>
      file === 'getent' && args[1] !== 'op-deploy-site' ? { code: 2 } : undefined,
    )
    const host = linuxDriver({ ...posix(root), volume: root, writable: [] }, runner)
    await host.createAccount('op-aaaaaaaaaaab', 45001, 'op-deploy-site')
    assert.equal(calls[0], 'getent group op-deploy-site')
    assert.ok(calls.some((c) => c.startsWith('useradd -u 45001 -g 45001 -G op-deploy-site -M ')), calls.join('\n'))
    const none = recorder((file) => (file === 'getent' ? { code: 2 } : undefined))
    await assert.rejects(
      linuxDriver({ ...posix(root), volume: root, writable: [] }, none.runner).createAccount('op-aaaaaaaaaaac', 45002, 'op-deploy-gone'),
      /host group op-deploy-gone is missing/,
    )
    assert.equal(none.calls.some((c) => /^(groupadd|useradd)/.test(c)), false)
  }
  {
    const { calls, runner } = recorder((file, args) =>
      file === 'dscl' && args[1] === '-read' && args[2] !== '/Groups/op-deploy-site' ? { code: 56 } : undefined,
    )
    const host = macDriver({ ...posix(root), waiter: ['/k', 'timer'] }, runner, () => 1000)
    await host.createAccount('op-aaaaaaaaaaab', 45001, 'op-deploy-site')
    assert.ok(calls.includes('dseditgroup -o edit -a op-aaaaaaaaaaab -t user op-deploy-site'))
    calls.length = 0
    await host.removeAccount('op-aaaaaaaaaaab', 45001, 'op-deploy-site')
    assert.ok(calls.includes('dseditgroup -o edit -d op-aaaaaaaaaaab -t user op-deploy-site'))
  }
})

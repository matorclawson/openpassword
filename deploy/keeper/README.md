# Host packet: leased SSH access

What an administrator runs, as root, to let a host take OpenPassword leases. Agents then reach the host only with
`openpassword ssh run TARGET HOST -- COMMAND`, as a fresh user made for that run and deleted after it.

Nothing here is run by an agent. Every step names what it changes; each can be run again.

Everything the keeper installs or writes is under the host's `ZEO_ROOT` (`/Users/Shared/zeo` on Macs, `/srv/zeo` on
Linux): the release in `bin/openpassword/`, settings in `config/openpassword-keeper/`, records and the host identity in
`state/openpassword-keeper/`, logs in `logs/openpassword-keeper/`, lease homes in `jobs/leases/`. Only sshd's own files
sit outside it: the CA key in `/etc/ssh` and the principal files in `/var/run` (emptied at boot, as they must be).
Below, `$ZEO_ROOT` stands for the host's root.

## Before you start (owner, in the console)

1. **Enroll the keeper's host.** Workspace → CLI hosts → add a host named for the machine (`build-1-keeper`). Keep the
   enrollment token for step 3.
2. **Make the target** after step 3 has enrolled the host: SSH targets → new target, keeper host = that host, source
   prefixes = the addresses agents connect from, grants = each agent's host-bound grant. Name it for what agents use it
   for (`deploy-profrod-site`, `gate-production-04`): they ask for it by that name. Note two values it shows:
   `authority` (the user CA public key line) and `snapshot_key` (the list key).

## On the host

1. **Release tree.** Install an OpenPassword release at `$ZEO_ROOT/bin/openpassword/<version>`, with
   `$ZEO_ROOT/bin/openpassword/current` pointing at it, including its `node/` runtime and
   `node_modules` (`tsx`, `zod`), owned by root and not writable by anyone else.
2. **Directories.**
   ```sh
   install -d -m 0700 -o root $ZEO_ROOT/config/openpassword-keeper $ZEO_ROOT/state/openpassword-keeper \
     $ZEO_ROOT/state/openpassword-keeper/host $ZEO_ROOT/logs/openpassword-keeper
   install -d -m 0755 -o root $ZEO_ROOT/jobs/leases     # lease homes; on Linux this must be on the lease volume
   ```
3. **Enroll** (paste the token at the prompt):
   ```sh
   cd $ZEO_ROOT/bin/openpassword/current && OPENPASSWORD_BROKER=https://BROKER \
     OPENPASSWORD_HOST_HOME=$ZEO_ROOT/state/openpassword-keeper/host node/bin/node packages/cli/dist/index.js host connect
   ```
4. **User CA.** Write the target's `authority` line to `/etc/ssh/openpassword_user_ca.pub` (mode 0644, root).
5. **sshd.** Copy `sshd-openpassword.conf` to `/etc/ssh/sshd_config.d/openpassword.conf` (mode 0644, root) and make
   sure `/etc/ssh/sshd_config` includes `sshd_config.d/*` (macOS and current Debian/Ubuntu do). It applies to `op-*`
   users only: the CA is trusted for no other account. Check, then reload:
   ```sh
   sshd -t && sshd -T -C user=op-aaaaaaaaaaaa,host=x,addr=192.0.2.1,laddr=192.0.2.2,lport=22 | grep -i -e trustedusercakeys -e principalsfile
   # macOS: launchctl kickstart -k system/com.openssh.sshd    Linux: systemctl reload ssh
   ```
   macOS: if Remote Login is limited to listed users, set `ssh_group` to `com.apple.access_ssh` below.
6. **Settings**, `$ZEO_ROOT/config/openpassword-keeper/keeper.json` (mode 0600, root; paths written out in full):
   ```json
   {
     "origin": "https://BROKER",
     "host_home": "ZEO_ROOT/state/openpassword-keeper/host",
     "list_key": "SNAPSHOT_KEY",
     "ca": "/etc/ssh/openpassword_user_ca.pub",
     "principals": "/var/run/openpassword/principals",
     "homes": "ZEO_ROOT/jobs/leases"
   }
   ```
   - **macOS:** optionally `"searched"` (default: the homes, `$ZEO_ROOT/tmp`, `/private/tmp`, `/private/var/tmp`,
     `/private/var/folders`, `/Users/Shared` without `$ZEO_ROOT` in it). Set it if the host has other world-writable
     directories: `find / -xdev -type d -perm -0002 2>/dev/null` on each volume a lease user can reach. Optional
     `"ssh_group"`.
   - **Linux:** add `"volume"` (the lease volume, mounted with `usrquota`, quotas on) and `"writable"` (every other
     place a user can write, each on that volume: `/tmp`, `/var/tmp`, `/dev/shm` bound or mounted there).
7. **Check** (changes nothing; every line must read `ok`):
   ```sh
   cd $ZEO_ROOT/bin/openpassword/current && ZEO_ROOT=$ZEO_ROOT node/bin/node --import tsx keeper/main.ts check
   ```
8. **Start the keeper.**
   - macOS: copy `org.openpassword.keeper.plist` to `/Library/LaunchDaemons/` (0644, root), then
     `launchctl bootstrap system /Library/LaunchDaemons/org.openpassword.keeper.plist`.
   - Linux: copy `openpassword-keeper.service` to `/etc/systemd/system/`, then
     `systemctl daemon-reload && systemctl enable --now openpassword-keeper`.
   Within a minute the target shows `keeper_polled_at`.

## Canary (one lease, end to end)

From an agent host with a grant on the target (`openpassword ssh targets` lists the ones it may ask for):
```sh
openpassword ssh run TARGET HOST -- sh -c 'id; touch ~/canary /tmp/canary-$USER; sleep 1'
```
The owner approves with a passkey. Expect `id` to print an `op-…` user with uid 45000–49999 and no admin groups. After
it exits, the request shows `removed` with every count zero, and on the host `dscl . -list /Users | grep '^op-'`
(macOS) or `getent passwd | grep '^op-'` (Linux) prints nothing.

Then check that the tools a run needs (shared locks, toolchains) work for a lease user before moving jobs to leases.

## Deploy targets (one command as a deploy account)

A deploy target lets a lease run one entry point through one sudo rule, for example deploy a site, and nothing else. The lease
user is still made and removed for each run; what it may do comes from three things the administrator sets up once:

1. **The host group**, named `op-deploy-` and the site (`op-deploy-profrod`): `groupadd op-deploy-profrod` (macOS:
   `dseditgroup -o create op-deploy-profrod`). The keeper never makes it; a lease for a target naming a group the host
   does not have fails and is granted nothing.
2. **The wrapper**: a copy of `deploy-wrapper.sh` with `ENTRY` set to the entry point installed on this host (check it:
   a repository may name a newer one than the host has), at the path the target's
   `command` names, root-owned, mode 0755:
   `install -o root -g root -m 0755 deploy-wrapper.sh /usr/local/libexec/openpassword/deploy-profrod-site`. It admits
   only its verbs (as shipped, `status` and `activate` with two commit hashes and an archive SHA-256) and passes standard
   input through.
3. **One sudo rule**, `/etc/sudoers.d/openpassword-deploy-profrod`, mode 0440, checked with `visudo -cf` before it is
   moved into place:
   ```
   %op-deploy-profrod ALL=(root) NOPASSWD: /usr/local/libexec/profrod/activate-v1.py
   ```
   The rule names exactly what the site's own deploy account may run (profrod's actuator refuses to run unless it is
   root), so a lease can do no more than that account.

Then, in the console, the target's `command` is the wrapper's path and its `host_group` the group. Its certificates
force that command, so whatever the caller asks to run, sshd runs the wrapper; the request the owner approves names both.
An agent deploys with `openpassword ssh run deploy-profrod-site HOST -- activate CANDIDATE PREVIOUS ARCHIVE < release.tar.gz`.
Deployed files belong to whoever the entry point makes them for and outlive the lease; the lease's own cleanup removes
only what its user owns.

## Undo

Stop and remove the keeper service (`launchctl bootout system/org.openpassword.keeper` or `systemctl disable --now
openpassword-keeper`), remove `/etc/ssh/sshd_config.d/openpassword.conf` and reload sshd. Retire the target in the
console only after every lease is reported removed.

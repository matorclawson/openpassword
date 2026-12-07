# Host packet: leased SSH access

What an administrator runs, as root, to let a host take OpenPassword leases. Agents then reach the host only with
`openpassword ssh run TARGET_ID HOST -- COMMAND`, as a fresh user made for that run and deleted after it.

Nothing here is run by an agent. Every step names what it changes; each can be run again.

## Before you start (owner, in the console)

1. **Enroll the keeper's host.** Workspace → CLI hosts → add a host named for the machine (`build-1-keeper`). Keep the
   enrollment token for step 3.
2. **Make the target** after step 3 has enrolled the host: SSH targets → new target, keeper host = that host, source
   prefixes = the addresses agents connect from, grants = each agent's host-bound grant. Note two values it shows:
   `authority` (the user CA public key line) and `snapshot_key` (the list key).

## On the host

1. **Release tree.** Install an OpenPassword release at `/opt/openpassword/current`, including its `node/` runtime and
   `node_modules` (`tsx`, `zod`), owned by root and not writable by anyone else.
2. **Directories.**
   ```sh
   install -d -m 0700 -o root /etc/openpassword /var/lib/openpassword-keeper /var/lib/openpassword-keeper/host
   install -d -m 0755 -o root /var/lib/openpassword-leases     # macOS: lease homes; Linux: on the lease volume
   ```
3. **Enroll** (paste the token at the prompt):
   ```sh
   OPENPASSWORD_BROKER=https://BROKER OPENPASSWORD_HOST_HOME=/var/lib/openpassword-keeper/host \
     /opt/openpassword/current/node/bin/node /opt/openpassword/current/packages/cli/dist/index.js host connect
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
6. **Settings**, `/etc/openpassword/keeper.json` (mode 0600, root):
   ```json
   {
     "origin": "https://BROKER",
     "host_home": "/var/lib/openpassword-keeper/host",
     "list_key": "SNAPSHOT_KEY",
     "ca": "/etc/ssh/openpassword_user_ca.pub",
     "principals": "/var/run/openpassword/principals",
     "homes": "/var/lib/openpassword-leases"
   }
   ```
   - **macOS:** add `"searched"`: the homes and every world-writable directory (`find / -xdev -type d -perm -0002
     2>/dev/null` on each volume a lease user can reach, e.g. `/private/tmp`, `/private/var/tmp`, `/private/var/folders`,
     `/Users/Shared`, and any shared work volume). Optional `"ssh_group"`.
   - **Linux:** add `"volume"` (the lease volume, mounted with `usrquota`, quotas on) and `"writable"` (every other
     place a user can write, each on that volume: `/tmp`, `/var/tmp`, `/dev/shm` bound or mounted there).
7. **Check** (changes nothing; every line must read `ok`):
   ```sh
   cd /opt/openpassword/current && node/bin/node --import tsx keeper/main.ts check
   ```
8. **Start the keeper.**
   - macOS: copy `org.openpassword.keeper.plist` to `/Library/LaunchDaemons/` (0644, root), then
     `launchctl bootstrap system /Library/LaunchDaemons/org.openpassword.keeper.plist`.
   - Linux: copy `openpassword-keeper.service` to `/etc/systemd/system/`, then
     `systemctl daemon-reload && systemctl enable --now openpassword-keeper`.
   Within a minute the target shows `keeper_polled_at`.

## Canary (one lease, end to end)

From an agent host with a grant on the target:
```sh
openpassword ssh run TARGET_ID HOST -- sh -c 'id; touch ~/canary /tmp/canary-$USER; sleep 1'
```
The owner approves with a passkey. Expect `id` to print an `op-…` user with uid 45000–49999 and no admin groups. After
it exits, the request shows `removed` with every count zero, and on the host `dscl . -list /Users | grep '^op-'`
(macOS) or `getent passwd | grep '^op-'` (Linux) prints nothing.

Then check that the tools a run needs (shared locks, toolchains) work for a lease user before moving jobs to leases.

## Undo

Stop and remove the keeper service (`launchctl bootout system/org.openpassword.keeper` or `systemctl disable --now
openpassword-keeper`), remove `/etc/ssh/sshd_config.d/openpassword.conf` and reload sshd. Retire the target in the
console only after every lease is reported removed.

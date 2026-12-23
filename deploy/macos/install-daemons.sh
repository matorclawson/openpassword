#!/bin/bash
# macOS: the host bridge (ac.zeo.openpassword.host) and the key-file keeper (ac.zeo.openpassword.keeper) as system daemons, so they run with no login session and come back
# after a restart. They run as the account whose programs receive keys, from a copy of the client that only root can
# change. Layout: the program in /usr/local/libexec/ac.zeo/openpassword (versions/<digest> and a `current` link), its identity
# and state in ~ACCOUNT/Library/Application Support/ac.zeo/openpassword/state, its logs in ~ACCOUNT/Library/Logs/ac.zeo/openpassword.
# DIR/state/openpassword-host, where they were before, becomes a link to the state folder, so socket paths already in use keep
# working. One run per computer, as root:
#   sudo bash install-daemons.sh --user ACCOUNT --zeo-root DIR --broker URL --node NODE --client FILE --client-sha256 HEX
# The account also gets the command ~ACCOUNT/.local/bin/openpassword, which runs that client with the daemons' settings.
# With --print DIR nothing is installed: the two plists and the command are written to DIR for reading.
# With --check-path file|dir PATH nothing is installed: it says whether root or the caller alone can change PATH.
# The computer is connected separately (`openpassword host connect`, or `host fleet`), as ACCOUNT.
set -euo pipefail
umask 022
die() { echo "STOPPED: $*" >&2; exit 1; }
# Nothing is taken from the caller's PATH: this runs as root.
PATH=/usr/bin:/bin:/usr/sbin:/sbin
# Whoever can write a file, or any folder above it, can swap what is run. So the path and every existing folder above it
# is no link, belongs to root, and is writable by nobody else, by its mode or by an access list.
# The path itself, when it exists, is the kind of thing expected there: a file or a folder. A check that cannot be made
# is a refusal.
owners=0
trusted() { # file|dir PATH
  local kind=$1 p=$2 owner open acl found
  [[ "$p" = /* ]] || die "$p is not an absolute path"
  [ ! -L "$p" ] || die "$p is a link"
  if [ -e "$p" ]; then
    case $kind in
      file) [ -f "$p" ] || die "$p is not a regular file" ;;
      dir) [ -d "$p" ] || die "$p is not a folder" ;;
      *) die "unknown kind $kind" ;;
    esac
  fi
  while :; do
    if [ -e "$p" ] || [ -L "$p" ]; then
      [ ! -L "$p" ] || die "$p is a link"
      owner=$(stat -f %u "$p") || die "cannot read the owner of $p"
      [[ " $owners " = *" $owner "* ]] || die "$p is not owned by root"
      open=$(find "$p" -maxdepth 0 -perm +022) || die "cannot read the mode of $p"
      [ -z "$open" ] || die "$p can be changed by others than root"
      acl=$(ls -lde "$p") || die "cannot read the access list of $p"
      found=0
      grep -Eq '^ *[0-9]+: .* allow .*(write|append|add_file|add_subdirectory|delete|chown)' <<<"$acl" || found=$?
      case $found in
        1) ;;
        0) die "$p has an access list that lets others change it" ;;
        *) die "cannot check the access list of $p" ;;
      esac
    fi
    [ "$p" = / ] && break
    p=$(dirname "$p")
    [ ! -e "$p" ] || [ -d "$p" ] || die "$p is not a folder"
  done
}
# What was just written is there, as a file only root can change.
installed() {
  [ -f "$1" ] || die "$1 was not installed"
  trusted file "$1"
}
# The cutover replaces whatever runs now: the old bridge job (ac.zeo.openpassword.bridge, its name before the org-wide ones)
# or an earlier install of the two jobs. What ran is stopped and shown to be unloaded (so two bridges never serve one socket),
# its definitions are kept aside, and on any failure everything is put back: definitions, program link, state, jobs.
legacy_label=ac.zeo.openpassword.bridge
jobs="$legacy_label ac.zeo.openpassword.host ac.zeo.openpassword.keeper"
# Set while something has been changed and the new host has not been shown to run: an exit in between puts it back.
restore_on_failure=0
was_loaded=
daemons=/Library/LaunchDaemons
keep=
job_loaded() { launchctl print "system/$1" >/dev/null 2>&1; }
# Everything that touches the account's folders runs as the account: root never follows a path the account can change.
as_user() { sudo -u "$user" "$@"; }
stop_jobs() { # the LaunchDaemons folder, a folder of root's to keep the definitions in
  local label
  keep=$2
  was_loaded=
  for label in $jobs; do
    if job_loaded "$label" && [ ! -f "$1/$label.plist" ]; then
      # What is stopped must be loadable again: the only copy of a running job's definition is its file.
      die "the job $label is running but $1/$label.plist is missing, so it could not be restored; nothing was changed"
    fi
    [ ! -f "$1/$label.plist" ] || cp -p "$1/$label.plist" "$keep/$label.plist"
    if job_loaded "$label"; then was_loaded="$was_loaded $label"; fi
  done
  # Everything that runs is noted before anything is stopped, so a failure part way loads all of it again.
  restore_on_failure=1
  for label in $was_loaded; do
    launchctl bootout "system/$label" 2>/dev/null || true
    ! job_loaded "$label" || die "the job $label is still loaded and could not be stopped"
  done
}
# The state folder moves once. Old and new both holding files is a question for a person, not for this script.
moved=0
move_state() { # the old folder, the new folder
  moved=0
  if [ -L "$1" ]; then
    [ "$(as_user readlink "$1")" = "$2" ] || die "$1 is a link to somewhere else"
    as_user mkdir -p -m 0700 "$2"
    return 0
  fi
  as_user mkdir -p -m 0700 "$(dirname "$2")" "$(dirname "$1")"
  if [ -d "$1" ]; then
    if [ -e "$2" ]; then
      [ -z "$(as_user ls -A "$2")" ] || die "both $1 and $2 hold files; keep one and run this again"
      as_user rmdir "$2"
    fi
    [ ! -e "$1.before-layout" ] || die "$1.before-layout is left from an earlier run; check it and remove it"
    as_user rm -f "$1/bridge.sock"
    moved=1
    as_user cp -Rp "$1" "$2"
    as_user diff -r "$1" "$2" >/dev/null || die "the copy of the state folder differs from the original"
    as_user mv "$1" "$1.before-layout"
  else
    as_user mkdir -p -m 0700 "$2"
    moved=2
  fi
  as_user ln -s "$2" "$1"
}
# Every step is checked by hand: this is called where the shell does not stop at a failed command. The copy is removed only
# once the original is back where it was, so a failure never leaves the only copy of the key gone.
undo_state() { # the old folder, the new folder
  [ "$moved" != 0 ] || return 0
  if [ -L "$1" ]; then as_user rm -f "$1" || return 1; fi
  if [ "$moved" = 1 ]; then
    if [ -d "$1.before-layout" ]; then
      [ ! -e "$1" ] || return 1
      as_user mv "$1.before-layout" "$1" || return 1
    fi
    [ -d "$1" ] && [ ! -L "$1" ] || return 1
    as_user rm -rf "$2" || return 1
  fi
  [ ! -L "$1" ] || return 1
  moved=0
}
# Whether a bridge answers on the socket: any HTTP answer counts, a refused or silent socket does not.
bridge_answers() { as_user curl -s -o /dev/null --max-time 2 --unix-socket "$1" http://bridge/; }
# launchd accepting a definition does not mean the program serves. If a bridge was answering, the new one has to answer too.
confirm_host() { # the socket, whether one answered before, seconds to wait
  [ "$2" = 1 ] || return 0
  local left=$3
  until bridge_answers "$1"; do
    [ "$left" -gt 0 ] || die "the new host did not start answering on $1"
    left=$((left - 1))
    sleep 1
  done
}
# `current` names the version that runs. It is replaced by rename, never followed while it is made.
previous=
point_current() { # the program folder, the link's target ("" removes the link)
  if [ -z "$2" ]; then rm -f "$1/current"; return; fi
  ln -sfn "$2" "$1/current.new" || return 1
  mv -fh "$1/current.new" "$1/current" 2>/dev/null || mv -fT "$1/current.new" "$1/current"
}
# What `current` names now, for putting back. Only a link that is not there means a first install: one that cannot be read, or
# names something else, stops the run here, before anything is changed, because putting back would lose it.
read_current() { # the program folder
  previous=
  if [ -L "$1/current" ]; then
    previous=$(readlink "$1/current") || die "cannot read $1/current"
    [[ "$previous" =~ ^versions/[0-9a-f]{16}$ ]] || die "$1/current does not name a version: $previous"
  else
    [ ! -e "$1/current" ] || die "$1/current is not a link"
  fi
}
# One installer at a time: the jobs, the link and the state are shared. A run that stopped halfway keeps the lock.
lock=
take_lock() { # the program folder
  mkdir "$1/.installing" 2>/dev/null || die "another install is running, or one stopped halfway: check, then remove $1/.installing"
  lock=$1/.installing
}
# The jobs this run has loaded or tried to load. Putting back starts by showing each of them gone.
started=
incomplete=0
halfway() { # what could not be done
  incomplete=1
  echo "STOPPED HALFWAY: $1. Saved definitions are in $keep; the state is in ${old_state:-}, ${old_state:-}.before-layout or ${state:-}. Put it right by hand, then remove ${lock:-the lock}." >&2
}
put_back() { # the LaunchDaemons folder
  local label failed=0
  restore_on_failure=0
  for label in $started; do
    launchctl bootout "system/$label" 2>/dev/null || true
    if job_loaded "$label"; then halfway "the new job $label is still loaded, so nothing was put back"; return 1; fi
  done
  if ! undo_state "${old_state:-}" "${state:-}"; then halfway "the state folder could not be moved back, so no job was started"; return 1; fi
  for label in $jobs; do
    if [ -f "$keep/$label.plist" ]; then cp -p "$keep/$label.plist" "$1/$label.plist" || failed=1
    else rm -f "$1/$label.plist" || failed=1; fi
  done
  if [ -n "${lib_current_set:-}" ]; then point_current "$lib" "$previous" || failed=1; fi
  if [ "$failed" != 0 ]; then halfway "a definition or the program link could not be restored"; return 1; fi
  for label in $was_loaded; do
    job_loaded "$label" || launchctl bootstrap system "$1/$label.plist" || halfway "$label could not be loaded again from $1/$label.plist"
  done
}
# The new host runs: what was kept for going back is given up.
finish_cutover() { # the LaunchDaemons folder, the old state folder
  restore_on_failure=0
  rm -f "$1/$legacy_label.plist"
  [ "$moved" != 1 ] || as_user rm -rf "$2.before-layout"
}
# The account's `openpassword` command: the installed client with the daemons' server, socket and identity, so a shell
# needs no settings to speak of this computer. A setting already in the environment stands. Written as the account,
# never as root, and only where there is nothing or an earlier one of this installer's.
command_mark='# Written by the OpenPassword daemon installer.'
command_script() {
  cat <<COMMAND
#!/bin/sh
$command_mark
export OPENPASSWORD_BROKER="\${OPENPASSWORD_BROKER:-$broker}"
export OPENPASSWORD_HOST_SOCKET="\${OPENPASSWORD_HOST_SOCKET:-$sock}"
export OPENPASSWORD_HOST_HOME="\${OPENPASSWORD_HOST_HOME:-$state}"
exec '$node' '$lib/current/openpassword-cli.cjs' "\$@"
COMMAND
}
install_command() { # the account's home
  local target=$1/.local/bin/openpassword staged
  if as_user test -e "$target" || as_user test -L "$target"; then
    if ! as_user grep -qxF "$command_mark" "$target" 2>/dev/null; then
      echo "NOTE: $target was not written by this installer, so it is left as it is."
      return 0
    fi
  fi
  as_user mkdir -p "$1/.local/bin" || return 1
  # Staged under a name made for this run, so no file that is already there is written over or moved.
  staged=$(as_user mktemp "$1/.local/bin/.openpassword.XXXXXX") || return 1
  if ! { command_script | as_user tee "$staged" >/dev/null && as_user chmod 0755 "$staged" && as_user mv -f "$staged" "$target"; }; then
    as_user rm -f "$staged"
    return 1
  fi
  echo "The command is $target; put $1/.local/bin on the PATH if it is not there."
}
# Every way out of the cutover goes through here.
cutover_exit() {
  local status=$?
  if [ "$status" != 0 ] && [ "$restore_on_failure" = 1 ]; then put_back "$daemons" || true; fi
  rm -f "${tmp:-}"
  # What is needed to recover by hand stays, and so does the lock, so no later run writes over it.
  if [ "$incomplete" = 0 ]; then
    [ -z "$keep" ] || rm -rf "$keep"
    [ -z "$lock" ] || rmdir "$lock"
  fi
  return "$status"
}
# Sourced to be tested: only the functions above are defined.
[ "${BASH_SOURCE[0]}" = "$0" ] || return 0
if [ "${1:-}" = --check-path ]; then
  owners="0 $(id -u)"
  trusted "${2:?--check-path needs file or dir}" "${3:?--check-path needs a path}"
  exit 0
fi
user= zeo_root= broker= node= client= sha= print=
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || die "$1 needs a value"
  case $1 in
    --user) user=$2 ;;
    --zeo-root) zeo_root=$2 ;;
    --broker) broker=$2 ;;
    --node) node=$2 ;;
    --client) client=$2 ;;
    --client-sha256) sha=$2 ;;
    --print) print=$2 ;;
    *) die "unknown argument $1" ;;
  esac
  shift 2
done
# Everything written into a plist is checked first: nothing here needs a character that XML would read as markup.
plain='^[A-Za-z0-9._/:-]+$'
for v in "$user" "$zeo_root" "$broker" "$node" "$client"; do [[ "$v" =~ $plain ]] || die "a value is missing or has an unexpected character"; done
[[ "$sha" =~ ^[a-f0-9]{64}$ ]] || die "--client-sha256 is 64 hex digits"
[[ "$zeo_root" = /* && "$node" = /* && "$client" = /* && "$broker" = https://* ]] || die "paths are absolute and the broker is https"
lib=/usr/local/libexec/ac.zeo/openpassword
if [ "$(uname -s)" = Darwin ]; then
  home=$(dscl . -read "/Users/$user" NFSHomeDirectory 2>/dev/null | sed -n 's/^NFSHomeDirectory: //p' || true)
else
  home=$(getent passwd "$user" | cut -d: -f6 || true)
fi
# Reading the definitions on a computer without the account is still possible.
[ -n "$home" ] || [ -z "$print" ] || home=/Users/$user
[[ "$home" = /* && "$home" =~ $plain ]] || die "no home folder for $user that can be written into a definition"
old_state=$zeo_root/state/openpassword-host
state="$home/Library/Application Support/ac.zeo/openpassword/state"
logs=$home/Library/Logs/ac.zeo/openpassword
sock=$state/bridge.sock
[ "${#sock}" -lt 104 ] || die "the socket path is too long"

plist() { # label, then the client's arguments
  local label=$1 a
  shift
  cat <<HEAD
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$label</string>
<key>UserName</key><string>$user</string>
<key>ProgramArguments</key><array>
  <string>$node</string>
  <string>$lib/current/openpassword-cli.cjs</string>
HEAD
  for a in "$@"; do echo "  <string>$a</string>"; done
  cat <<ENVIRONMENT
</array>
<key>EnvironmentVariables</key><dict>
  <key>ZEO_ROOT</key><string>$zeo_root</string>
  <key>OPENPASSWORD_BROKER</key><string>$broker</string>
  <key>OPENPASSWORD_HOST_SOCKET</key><string>$sock</string>
  <key>OPENPASSWORD_HOST_HOME</key><string>$state</string>
</dict>
<key>RunAtLoad</key><true/>
<key>Umask</key><integer>63</integer>
<key>StandardErrorPath</key><string>$logs/$label.log</string>
ENVIRONMENT
}
host() { plist ac.zeo.openpassword.host host serve; echo '<key>KeepAlive</key><true/>'; echo '</dict></plist>'; }
# The keeper ends when there is nothing to watch, so it is started again each minute rather than held running.
keeper() { plist ac.zeo.openpassword.keeper secret keeper; echo '<key>StartInterval</key><integer>60</integer>'; echo '</dict></plist>'; }

if [ -n "$print" ]; then
  host > "$print/ac.zeo.openpassword.host.plist"
  keeper > "$print/ac.zeo.openpassword.keeper.plist"
  command_script > "$print/openpassword"
  exit 0
fi

[ "$(uname -s)" = Darwin ] || die "this is for macOS"
[ "$(id -u)" = 0 ] || die "run with sudo"
id "$user" >/dev/null 2>&1 || die "no account $user"
# A daemon that runs another account's program would hand that account's keys to whoever can change it.
# The program itself, with links followed.
node=$(realpath "$node") || die "no such program"
[[ "$node" =~ $plain ]] || die "the program's real path has an unexpected character"
trusted file "$node"
# Where the client and the daemon definitions go, before anything is written there.
version=$lib/versions/${sha:0:16}
trusted dir "$lib"
trusted dir "$version"
trusted file "$version/openpassword-cli.cjs"
for label in $jobs; do trusted file "$daemons/$label.plist"; done
install -d -m 0755 -o root -g wheel "$lib" "$lib/versions" "$version"
trusted dir "$version"
[ ! -e "$lib/current" ] && [ ! -L "$lib/current" ] || { [ -L "$lib/current" ] && [ "$(stat -f %u "$lib/current")" = 0 ]; } || die "$lib/current is not root's link"
trap cutover_exit EXIT
take_lock "$lib"
read_current "$lib"
tmp=$(mktemp "$lib/.client.XXXXXX")
# Checked after the copy, so what was checked is what runs.
cp "$client" "$tmp"
[ "$(shasum -a 256 < "$tmp" | cut -c1-64)" = "$sha" ] || die "the client does not have that digest"
install -m 0644 -o root -g wheel "$tmp" "$version/openpassword-cli.cjs"
installed "$version/openpassword-cli.cjs"
as_user mkdir -p -m 0700 "$logs"
# Both definitions are written and checked before anything running is touched: a plist that cannot be written fails here,
# while what runs now still runs.
staged=$(mktemp -d "$lib/.staged.XXXXXX")
keep=$staged
for job in host keeper; do
  "$job" > "$staged/new-$job.plist"
  plutil -lint "$staged/new-$job.plist" >/dev/null || die "the $job plist is not valid"
done
# Then the cutover. From here to the new host running, any failure puts back what was there.
answered=0
! bridge_answers "$old_state/bridge.sock" || answered=1
stop_jobs "$daemons" "$staged"
move_state "$old_state" "$state"
lib_current_set=1
point_current "$lib" "versions/${sha:0:16}"
for job in host keeper; do
  target=$daemons/ac.zeo.openpassword.$job.plist
  install -m 0644 -o root -g wheel "$staged/new-$job.plist" "$target"
  installed "$target"
  started="$started ac.zeo.openpassword.$job"
  launchctl bootstrap system "$target" || die "could not load $job"
done
confirm_host "$sock" "$answered" 30
finish_cutover "$daemons" "$old_state"
rm -rf /usr/local/libexec/openpassword-host
# After the daemons run: a command that cannot be written undoes nothing.
install_command "$home" || echo "NOTE: the openpassword command could not be written in $home/.local/bin."
echo "DONE: the bridge and the keeper run as $user, without a login session."
echo "The bridge starts serving once this computer is connected: run \`openpassword host connect\` as $user with"
echo "OPENPASSWORD_HOST_HOME=\"$state\". Logs are in $logs."

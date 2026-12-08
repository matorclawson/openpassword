#!/bin/sh
# The one command a deploy target's certificates force (see "Deploy targets" in README.md). sshd runs it as the lease
# user, with what the caller asked for in SSH_ORIGINAL_COMMAND; it admits only the verbs below and hands them, and
# standard input, to the deploy entry point through the one sudo rule the host packet installs for the target's group.
# The host packet installs a copy, root-owned and mode 0755, with ENTRY set to the entry point installed on that host
# (check the path: profrod's actuator refuses to run unless it is root, so the rule names root for that path alone), at
# the path the target's `command` names.
set -eu
ENTRY=/usr/local/libexec/profrod/activate-v1.py

usage() {
  echo 'Only: status | activate CANDIDATE_SHA EXPECTED_PREVIOUS_SHA ARCHIVE_SHA256' >&2
  exit 64
}
# Exactly LENGTH lower-case hexadecimal digits.
hex() {
  case $1 in *[!0-9a-f]* | '') return 1 ;; esac
  [ "${#1}" -eq "$2" ]
}

request=${SSH_ORIGINAL_COMMAND-}
# Words only: no globbing, and nothing the caller sends is read by a shell.
set -f
# shellcheck disable=SC2086
set -- $request
[ "$#" -ge 1 ] || usage
case $1 in
  status)
    [ "$#" -eq 1 ] || usage
    exec /usr/bin/sudo -n -- "$ENTRY" status
    ;;
  activate)
    [ "$#" -eq 4 ] || usage
    hex "$2" 40 && hex "$3" 40 && hex "$4" 64 || usage
    exec /usr/bin/sudo -n -- "$ENTRY" activate "$2" "$3" "$4"
    ;;
  *) usage ;;
esac

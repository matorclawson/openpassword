#!/bin/sh
# make doctor: says whether this machine has what the project needs. It installs and writes nothing, reads no
# project data or environment file, and reaches no network. Exit 0 when every required tool is present and new
# enough, 1 otherwise. Missing optional tools are notes.
export GOTOOLCHAIN=local GOENV=off
bad=0

ok() { printf 'ok       %s\n' "$1"; }
missing() { printf 'MISSING  %s\n' "$1"; bad=1; }
note() { printf 'note     %s\n' "$1"; }
have() { command -v "$1" >/dev/null 2>&1; }

if have node; then
	version=$(node --version 2>/dev/null)
	number=${version#v}
	major=${number%%.*}
	case $major in
	'' | *[!0-9]*) missing "node: could not read its version" ;;
	*)
		if [ "$major" -ge 24 ]; then ok "node $number"; else missing "node $number is older than 24"; fi
		;;
	esac
else
	missing "node 24 or later"
fi

for tool in npm make; do
	if have "$tool"; then ok "$tool"; else missing "$tool"; fi
done

if have go; then
	# Run away from the project so that no go.mod asks for another toolchain.
	version=$(cd / && go version 2>/dev/null)
	number=${version#go version go}
	number=${number%% *}
	major=${number%%.*}
	rest=${number#*.}
	minor=${rest%%[!0-9]*}
	case "$major:$minor" in
	*[!0-9:]* | :* | *:) missing "go: could not read its version" ;;
	*)
		if [ "$major" -gt 1 ]; then
			ok "go $number"
		elif [ "$major" -eq 1 ] && [ "$minor" -ge 25 ]; then
			ok "go $number"
		else
			missing "go $number is older than 1.25"
		fi
		;;
	esac
else
	missing "go 1.25 or later (needed by make setup)"
fi

optional() {
	if have "$1"; then ok "$1"; else note "$1 not found: $2"; fi
}
optional ffmpeg "the media helpers need it"
optional ffprobe "the media helpers need it"
optional borg "needed for borg backups and make backup-test"
optional age "needed for backups encrypted to your own key"
optional python3 "needed by make conformance"

exit "$bad"

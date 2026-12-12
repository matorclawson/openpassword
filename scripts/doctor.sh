#!/bin/sh
# make doctor: says whether this machine has what the project needs. It installs and writes nothing, reads no
# project data or environment file, and reaches no network. Exit 0 when every required tool is present and new
# enough, 1 otherwise. Missing optional tools are notes. The one project file it reads is engines/go.mod.
export GOTOOLCHAIN=local GOENV=off
bad=0
case $0 in
*/*) root=${0%/*}/.. ;;
*) root=.. ;;
esac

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

# The Go version the engines ask for, read from their module file.
need=''
if [ -r "$root/engines/go.mod" ]; then
	while read -r key value _; do
		if [ "$key" = go ]; then
			need=$value
			break
		fi
	done <"$root/engines/go.mod"
fi
need_major=${need%%.*}
need_rest=${need#*.}
need_minor=${need_rest%%[!0-9]*}
# A module may ask for a language version (1.25), a prerelease (1.25rc2) or a release (1.25.0). Within one minor
# version Go orders them: language version, betas, release candidates, releases.
need_tail=${need_rest#"$need_minor"}
need_patch=${need_tail#.}
need_patch=${need_patch%%[!0-9]*}

# Sets stage (1 beta, 2 release candidate, 0 neither) and serial from the text after a minor version.
prerelease() {
	case $1 in
	beta*) stage=1 serial=${1#beta} ;;
	rc*) stage=2 serial=${1#rc} ;;
	*) stage=0 serial='' ;;
	esac
	serial=${serial%%[!0-9]*}
	serial=${serial:-0}
}
prerelease "$need_tail"
need_stage=$stage need_serial=$serial
case "$need_major:$need_minor" in
*[!0-9:]* | :* | *:)
	missing "go: engines/go.mod names no readable version"
	need=''
	;;
esac

if [ -z "$need" ]; then
	:
elif have go; then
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
		tail=${rest#"$minor"}
		new=no
		if [ "$major" -gt "$need_major" ]; then
			new=yes
		elif [ "$major" -eq "$need_major" ] && [ "$minor" -gt "$need_minor" ]; then
			new=yes
		elif [ "$major" -eq "$need_major" ] && [ "$minor" -eq "$need_minor" ]; then
			case $tail in
			rc* | beta*)
				prerelease "$tail"
				if [ -z "$need_tail" ]; then
					new=yes
				elif [ "$need_stage" -gt 0 ]; then
					if [ "$stage" -gt "$need_stage" ]; then
						new=yes
					elif [ "$stage" -eq "$need_stage" ] && [ "$serial" -ge "$need_serial" ]; then
						new=yes
					fi
				fi
				;;
			*)
				patch=${tail#.}
				patch=${patch%%[!0-9]*}
				if [ "${patch:-0}" -ge "${need_patch:-0}" ]; then new=yes; fi
				;;
			esac
		fi
		if [ "$new" = yes ]; then ok "go $number"; else missing "go $number is older than $need"; fi
		;;
	esac
else
	missing "go $need or later (needed by make setup)"
fi

# The Rust version of the gateway, read from the script that builds it.
rust=''
if [ -r "$root/scripts/build-engines.sh" ]; then
	while IFS='=' read -r key value; do
		if [ "$key" = RUST_VERSION ]; then rust=$value; fi
	done <"$root/scripts/build-engines.sh"
fi
if [ -n "$rust" ]; then
	found=''
	if have cargo; then found=$(cd / && RUSTUP_TOOLCHAIN=$rust rustc --version 2>/dev/null); fi
	case $found in
	"rustc $rust "*) ok "rust $rust" ;;
	*) missing "rust $rust (needed by make setup)" ;;
	esac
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

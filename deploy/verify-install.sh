#!/bin/sh
# Checks an installed systemd deployment. It changes nothing and prints check names and outcomes only.
#
#   On the installed host, as root:       sh deploy/verify-install.sh
#   From a machine that must not reach    sh deploy/verify-install.sh --outside HOST CONSOLE_PORT BROKER_PORT
#   the service ports:
#
# Exit 0 when every check passes, 1 when one fails, 2 on wrong use. A tool that fails or says nothing is a failure.
# It does not open files in the state directory. From the units' settings it takes the two ports and nothing else.
# Not covered: sockets held by a systemd socket unit, UDP and Unix sockets, and any firewall.
set -u
set -f
bad=0
broker=openpassword-broker.service
console=openpassword-web.service
newline='
'

pass() { printf 'ok    %s\n' "$1"; }
fail() {
	printf 'FAIL  %s\n' "$1"
	bad=1
}
number() {
	case $1 in
	'' | *[!0-9]*) return 1 ;;
	esac
	[ "$1" -ge 1 ] && [ "$1" -le 65535 ]
}

outside() {
	host=$1
	if curl -sS -o /dev/null --max-time 15 --fail "https://$host/api/health"; then
		pass "HTTPS health answers"
	else
		fail "HTTPS health does not answer"
	fi
	for port in "$2" "$3"; do
		curl -sS -o /dev/null --connect-timeout 5 --max-time 10 "http://$host:$port/" 2>/dev/null
		code=$?
		# 7: connection refused or unreachable. 28: no answer in time. Anything else proves nothing.
		case $code in
		7 | 28) pass "port $port is closed from here" ;;
		0 | 52 | 56) fail "port $port is reachable from here" ;;
		*) fail "port $port could not be checked (curl exit $code)" ;;
		esac
	done
}

# Sets broker_port from the broker unit's own settings. Other settings are dropped unprinted.
find_broker_port() {
	broker_port=4141
	if ! settings=$(systemctl show "$broker" --property=Environment --value); then return 1; fi
	for word in $settings; do
		case $word in
		OPENPASSWORD_PORT=*) broker_port=${word#OPENPASSWORD_PORT=} ;;
		esac
	done
	settings=''
	number "$broker_port"
}

find_console_port() {
	console_port=''
	if ! command_line=$(systemctl show "$console" --property=ExecStart --value); then return 1; fi
	previous=''
	for word in $command_line; do
		case $previous in
		-p | --port) console_port=$word ;;
		esac
		previous=$word
	done
	number "$console_port"
}

loopback() {
	case $1 in
	127.* | '[::1]':* | '[::ffff:127.'*) return 0 ;;
	esac
	return 1
}

# Every TCP listener owned by either unit must be on loopback, and each unit must listen on its configured port.
listeners() {
	if ! table=$(ss -H -l -t -n -p); then
		fail "listeners: ss failed"
		return
	fi
	if [ -z "$table" ]; then
		fail "listeners: ss reported nothing"
		return
	fi
	seen_broker=no
	seen_console=no
	open=0
	old_ifs=$IFS
	IFS=$newline
	for line in $table; do
		IFS=$old_ifs
		# State, two queue counts, local address, peer address, then the owners.
		set -- $line
		address=$4
		rest=$line
		while :; do
			case $rest in
			*pid=*) ;;
			*) break ;;
			esac
			rest=${rest#*pid=}
			pid=${rest%%[!0-9]*}
			if ! unit=$(ps -o unit= -p "$pid"); then
				fail "listeners: could not tell which unit owns a socket"
				continue
			fi
			set -- $unit
			unit=${1-}
			case $unit in
			"$broker") port=$broker_port ;;
			"$console") port=$console_port ;;
			*) continue ;;
			esac
			if ! loopback "$address"; then
				fail "$unit listens beyond loopback on $address"
				open=1
			fi
			if [ "${address##*:}" = "$port" ]; then
				case $unit in
				"$broker") seen_broker=yes ;;
				*) seen_console=yes ;;
				esac
			fi
		done
		IFS=$newline
	done
	IFS=$old_ifs
	if [ "$seen_broker" = yes ]; then pass "broker listens on its port"; else fail "broker is not listening on port $broker_port"; fi
	if [ "$seen_console" = yes ]; then pass "console listens on its port"; else fail "console is not listening on port $console_port"; fi
	if [ "$open" = 0 ] && [ "$seen_broker$seen_console" = yesyes ]; then pass "both units listen on loopback only"; fi
}

health() {
	if body=$(curl -sS --fail --max-time 10 "$2"); then
		case $body in
		*'"status":"ok"'*) pass "$1 health is ok" ;;
		*) fail "$1 health is not ok" ;;
		esac
	else
		fail "$1 health does not answer"
	fi
}

inside() {
	if ! user=$(id -u); then user=unknown; fi
	if [ "$user" != 0 ]; then
		fail "run as root: socket owners and the state directory cannot be read otherwise"
		return
	fi
	for unit in "$broker" "$console"; do
		if systemctl is-active --quiet "$unit"; then pass "$unit is active"; else fail "$unit is not active"; fi
	done
	ports=yes
	if ! find_broker_port; then
		fail "broker port could not be read from the unit"
		ports=no
	fi
	if ! find_console_port; then
		fail "console port could not be read from the unit"
		ports=no
	fi
	if [ "$ports" = yes ]; then
		listeners
		health broker "http://127.0.0.1:$broker_port/health"
		health console "http://127.0.0.1:$console_port/api/health"
	fi
	# Only the directory's own mode is read.
	if mode=$(stat -L -c %a "${OPENPASSWORD_STATE_DIR:-/var/lib/openpassword}"); then
		case $mode in
		?00) pass "state directory is closed to group and others" ;;
		*) fail "state directory mode $mode lets group or others in" ;;
		esac
	else
		fail "state directory mode could not be read"
	fi
}

case ${1-} in
'')
	inside
	;;
--outside)
	if [ "$#" != 4 ] || ! number "$3" || ! number "$4"; then
		echo 'usage: verify-install.sh --outside HOST CONSOLE_PORT BROKER_PORT' >&2
		exit 2
	fi
	case $2 in
	'' | -* | *[!A-Za-z0-9.-]*)
		echo 'verify-install.sh: HOST must be a host name or IPv4 address' >&2
		exit 2
		;;
	esac
	outside "$2" "$3" "$4"
	;;
*)
	echo 'usage: verify-install.sh [--outside HOST CONSOLE_PORT BROKER_PORT]' >&2
	exit 2
	;;
esac
exit "$bad"

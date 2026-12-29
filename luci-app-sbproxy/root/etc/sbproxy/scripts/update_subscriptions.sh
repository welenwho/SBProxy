#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
#
# Copyright (C) 2023 ImmortalWrt.org

. /etc/sbproxy/scripts/update_jobs.sh || exit 1

RESULT_TTL=900
RESULT_LIMIT=32

subscription_result_is_fresh() {
	local modified
	modified="$(date -r "$1" +%s 2>/dev/null)" || return 1
	[ "$modified" -gt "$2" ]
}

prune_subscription_jobs() (
	local cutoff="$1" ticket status kept=0
	cd "$SUBSCRIPTION_JOB_DIR" || exit 1
	# The submit lock is held and procd has no active worker. Leave room for one new ticket.
	rm -f status status.new ticket.????????????.new || exit 1
	for ticket in $(ls -1t ticket.???????????? 2>/dev/null); do
		if [ "$kept" -lt "$((RESULT_LIMIT - 1))" ] &&
		   read -r status 2>/dev/null < "$ticket" && [ "$status" != pending ] &&
		   subscription_result_is_fresh "$ticket" "$cutoff"; then
			kept=$((kept + 1))
		else
			rm -f "$ticket" || exit 1
		fi
	done
)

start_subscription_job() {
	local job reservation status now
	(umask 077; mkdir -p "$SUBSCRIPTION_JOB_DIR") || return 1
	exec 8>"$SUBSCRIPTION_JOB_DIR/submit.lock" || return 1
	flock -n 8 >/dev/null 2>&1 || return 2
	subscription_job_running
	status="$?"
	case "$status" in
	0) return 2 ;;
	1) ;;
	*) return 1 ;;
	esac

	now="$(date +%s)" || return 1
	prune_subscription_jobs "$((now - RESULT_TTL))" || return 1
	reservation="$(mktemp "$SUBSCRIPTION_JOB_DIR/ticket.XXXXXXXXXXXX")" || return 1
	job="${reservation##*.}"
	printf 'pending\n\n' > "$reservation" || return 1
	# procd owns this one-shot worker independently of the file.exec caller.
	if ! ubus call service add "$(printf '{"name":"%s","instances":{"worker":{"command":["/usr/libexec/sbproxy-subscription-update","%s"]}}}' \
		"$SUBSCRIPTION_JOB_SERVICE" "$job")" >/dev/null; then
		return 1
	fi
	printf '%s\n' "$job"
}

subscription_job_status() {
	local job="$1" ticket status marker now
	valid_subscription_ticket "$job" || return 1
	ticket="$SUBSCRIPTION_JOB_DIR/ticket.$job"
	{
		read -r status && read -r marker
	} 2>/dev/null < "$ticket" || return 1
	case "$status" in
	pending)
		if subscription_job_running "$job"; then
			printf '%s\n' pending
			return 0
		fi
		# The worker may have published the result before exiting.
		{
			read -r status && read -r marker
		} 2>/dev/null < "$ticket" || return 1
		;;
	esac
	case "$status" in ''|*[!0-9]*) return 1 ;; esac
	now="$(date +%s)" || return 1
	if ! subscription_result_is_fresh "$ticket" "$((now - RESULT_TTL))"; then
		rm -f "$ticket"
		return 1
	fi
	[ -z "$marker" ] || printf '%s\n' "$marker"
	return "$status"
}

case "$#:$1" in
1:--start) start_subscription_job ;;
2:--status) subscription_job_status "$2" ;;
0:)
	job="$(start_subscription_job)" || exit "$?"
	while :; do
		result="$(subscription_job_status "$job")"
		status="$?"
		[ "$result" = pending ] || break
		sleep 1
	done
	[ -z "$result" ] || printf '%s\n' "$result"
	exit "$status"
	;;
*) exit 1 ;;
esac

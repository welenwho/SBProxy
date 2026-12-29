#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
#
# Copyright (C) 2023 ImmortalWrt.org

. /etc/sbproxy/scripts/update_jobs.sh || exit 1

start_subscription_job() {
	local job reservation status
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

	reservation="$(mktemp "$SUBSCRIPTION_JOB_DIR/job.XXXXXXXXXXXX")" || return 1
	job="${reservation##*.}"
	rm -f "$reservation"
	write_subscription_job "$job" pending '' || return 1
	# procd owns this one-shot worker independently of the file.exec caller.
	if ! ubus call service add "$(printf '{"name":"%s","instances":{"worker":{"command":["/usr/libexec/sbproxy-subscription-update","%s"]}}}' \
		"$SUBSCRIPTION_JOB_SERVICE" "$job")" >/dev/null; then
		return 1
	fi
	printf '%s\n' "$job"
}

subscription_job_status() {
	local job="$1" saved status marker
	case "$job" in
	''|*[!A-Za-z0-9]*) return 1 ;;
	esac
	{
		read -r saved && read -r status && read -r marker
	} < "$SUBSCRIPTION_JOB_DIR/status" 2>/dev/null || return 1
	[ "$saved" = "$job" ] || return 1
	case "$status" in
	pending)
		if subscription_job_running; then
			printf '%s\n' pending
			return 0
		fi
		# The worker may have published the result before exiting.
		{
			read -r saved && read -r status && read -r marker
		} < "$SUBSCRIPTION_JOB_DIR/status" 2>/dev/null || return 1
		[ "$saved" = "$job" ] && [ "$status" != pending ] || return 1
		;;
	esac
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

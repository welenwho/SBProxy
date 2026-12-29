#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
#
# Copyright (C) 2023 ImmortalWrt.org

SCRIPTS_DIR="/etc/sbproxy/scripts"
SERVICE="/etc/init.d/sbproxy"
RUN_DIR="/var/run/sbproxy"
LOG_PATH="$RUN_DIR/sbproxy.log"

SUBSCRIPTION_JOB_DIR="/var/run/sbproxy-subscription-update"
SUBSCRIPTION_JOB_SERVICE="sbproxy-subscription-update"

valid_subscription_ticket() {
	case "$1" in
	*[!A-Za-z0-9]*) return 1 ;;
	????????????) return 0 ;;
	*) return 1 ;;
	esac
}

subscription_job_running() {
	local ticket="${1:-}" service="$SUBSCRIPTION_JOB_SERVICE" services
	services="$(ubus -t 1 call service list "$(printf '{"name":"%s"}' "$service")" 2>/dev/null)" || return 2
	[ "$(printf '%s\n' "$services" | jsonfilter -e "@[\"$service\"].instances.worker.running")" = true ] || return 1
	[ -z "$ticket" ] ||
		[ "$(printf '%s\n' "$services" | jsonfilter -e "@[\"$service\"].instances.worker.command[1]")" = "$ticket" ]
}

update_log() {
	printf '%s [%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" "$2" >> "$LOG_PATH"
}

lock_update_job() {
	mkdir -p "$RUN_DIR" || return 1
	# Serialize scheduled and manual updates through service application.
	exec 9>"$RUN_DIR/update_subscriptions.lock" || {
		update_log UPDATE "Failed to open the update lock."
		return 1
	}
	if ! flock -n 9 >/dev/null 2>&1; then
		update_log UPDATE "Update skipped because another update is running."
		return 2
	fi
	was_running=0
	update_service_running && was_running=1
	return 0
}

update_service_running() {
	"$SERVICE" running 9>&- >/dev/null 2>&1
}

run_subscription_update() {
	local resources_updated="$1" status action="" restart_message=""

	ucode "$SCRIPTS_DIR/update_subscriptions.uc" 9>&- 2>>"$LOG_PATH"
	status=$?
	case "$status" in
	4)
		status=0
		update_log SUBSCRIBE "No subscription URL configured; skipping update."
		[ "$resources_updated" != 1 ] || action=reload
		;;
	3)
		status=0
		action=restart
		restart_message="Restarting service..."
		;;
	*)
		if [ "$resources_updated" = 1 ]; then
			action=restart
			restart_message="Restarting service to apply updated resources..."
		fi
		;;
	esac

	# The job shell keeps the lock after the parser exits and while applying changes.
	if [ -n "$action" ] && { [ "$resources_updated" = 1 ] || [ "$was_running" -eq 1 ]; } &&
	   update_service_running; then
		[ -z "$restart_message" ] || update_log SUBSCRIBE "$restart_message"
		if ! "$SERVICE" "$action" 9>&- >/dev/null 2>&1; then
			update_log UPDATE "Failed to $action SBProxy; the updated configuration has not been applied."
			status=1
		fi
	fi

	if [ "$status" -ne 0 ]; then
		update_log SUBSCRIBE "Subscription update failed with exit code $status."
		return "$status"
	fi
	update_log SUBSCRIBE "Successfully updated subscriptions."
}

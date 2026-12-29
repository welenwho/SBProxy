#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
#
# Copyright (C) 2023 ImmortalWrt.org

SCRIPTS_DIR="/etc/sbproxy/scripts"
SERVICE="/etc/init.d/sbproxy"
RUN_DIR="/var/run/sbproxy"
LOG_PATH="$RUN_DIR/sbproxy.log"
LOCK_PATH="$RUN_DIR/update_subscriptions.lock"

mkdir -p "$RUN_DIR" || exit 1

log() {
	printf '%s [SUBSCRIBE] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG_PATH"
}

exec 9>"$LOCK_PATH" || {
	log "Failed to open the subscription update lock."
	exit 1
}

if ! flock -n 9 >"/dev/null" 2>&1; then
	log "Subscription update did not complete; another task may be running."
	exit 2
fi

was_running=0
"$SERVICE" running >/dev/null 2>&1 && was_running=1

ucode "$SCRIPTS_DIR/update_subscriptions.uc" 2>>"$LOG_PATH"
status=$?
restart_message=""
case "$status" in
4) exit 0 ;; # No subscriptions are configured.
3)
	status=0
	restart_message="Restarting service..."
	;;
0|1)
	if [ "${SBPROXY_RESOURCES_UPDATED:-0}" = "1" ]; then
		if [ "$status" -eq 0 ]; then
			restart_message="Restarting service..."
		else
			restart_message="Restarting service to apply updated resources..."
		fi
	fi
	;;
esac

# Keep the lock, but let the parser release its memory before applying changes.
if [ -n "$restart_message" ] && [ "$was_running" -eq 1 ] &&
	"$SERVICE" running >/dev/null 2>&1; then
	log "$restart_message"
	if ! "$SERVICE" restart >/dev/null 2>&1; then
		log "Failed to restart SBProxy; the updated configuration has not been applied."
		status=1
	fi
fi

if [ "$status" -ne 0 ]; then
	log "Subscription update failed with exit code $status."
	exit "$status"
fi
log "Successfully updated subscriptions."

#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
#
# Copyright (C) 2023 ImmortalWrt.org

. /etc/sbproxy/scripts/update_jobs.sh || exit 1
lock_update_job || exit "$?"

UPDATE_PROXY=""
if [ "$(uci -q get sbproxy.subscription.update_via_proxy)" = "1" ]; then
	MIXED_PORT="$(uci -q get sbproxy.infra.mixed_port)"
	case "$MIXED_PORT" in
	''|*[!0-9]*) MIXED_PORT="5330" ;;
	esac
	UPDATE_PROXY="http://127.0.0.1:$MIXED_PORT"
fi

SBPROXY_UPDATE_PROXY="$UPDATE_PROXY" "$SCRIPTS_DIR/update_resources.sh" 9>&-
RESOURCE_STATUS="$?"
RESOURCES_UPDATED=0
if [ "$RESOURCE_STATUS" -ne 2 ] &&
	grep -Eq '^(core|dashboard)_updated=1$' "$RUN_DIR/update_resources.result" 2>/dev/null; then
	RESOURCES_UPDATED=1
fi

run_subscription_update "$RESOURCES_UPDATED"

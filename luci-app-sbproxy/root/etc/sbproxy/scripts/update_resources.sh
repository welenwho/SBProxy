#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
#
# Copyright (C) 2022-2025 ImmortalWrt.org

NAME="sbproxy"
TARGET="${1:-all}"
case "$TARGET" in
all) TARGETS="geoip_cn geosite_cn dashboard yacd metacubexd" ;;
geoip_cn|geosite_cn|dashboard|yacd|metacubexd) TARGETS="$TARGET" ;;
*) printf '%s\n' "Invalid SBProxy resource: $TARGET" >&2; exit 1 ;;
esac

RESOURCES_DIR="${RESOURCES_DIR:-/etc/$NAME/resources}"
DASHBOARD_DIR="${DASHBOARD_DIR:-/etc/$NAME/dashboard}"
SINGBOX_DASHBOARD_DIR="${SINGBOX_DASHBOARD_DIR:-/etc/$NAME/dashboard-singbox}"
YACD_DASHBOARD_DIR="${YACD_DASHBOARD_DIR:-/etc/$NAME/dashboard-yacd}"
METACUBEXD_DASHBOARD_DIR="${METACUBEXD_DASHBOARD_DIR:-/etc/$NAME/dashboard-metacubexd}"
RUN_DIR="${RUN_DIR:-/var/run/$NAME}"
LOG_PATH="$RUN_DIR/$NAME.log"
RESULT_PATH="${2:-$RUN_DIR/update_resources.result}"
GEOIP_SOURCE="${GEOIP_SOURCE:-https://cdn.jsdelivr.net/gh/SagerNet/sing-geoip@rule-set/geoip-cn.srs}"
GEOIP_VERSION_URL="${GEOIP_VERSION_URL:-https://github.com/SagerNet/sing-geoip/releases/latest}"
GEOSITE_SOURCE="${GEOSITE_SOURCE:-https://cdn.jsdelivr.net/gh/SagerNet/sing-geosite@rule-set-unstable/geosite-cn.srs}"
GEOSITE_VERSION_URL="${GEOSITE_VERSION_URL:-https://github.com/SagerNet/sing-geosite/releases/latest}"
DASHBOARD_SOURCE="${DASHBOARD_SOURCE:-https://codeload.github.com/SagerNet/sing-box-dashboard/zip/refs/heads/gh-pages}"
DASHBOARD_VERSION_URL="${DASHBOARD_VERSION_URL:-https://github.com/SagerNet/sing-box-dashboard/commits/gh-pages.atom}"
YACD_SOURCE="${YACD_SOURCE:-https://codeload.github.com/MetaCubeX/Yacd-meta/zip/refs/heads/gh-pages}"
YACD_VERSION_URL="${YACD_VERSION_URL:-https://github.com/MetaCubeX/Yacd-meta/commits/gh-pages.atom}"
METACUBEXD_SOURCE="${METACUBEXD_SOURCE:-https://codeload.github.com/MetaCubeX/metacubexd/zip/refs/heads/gh-pages}"
METACUBEXD_VERSION_URL="${METACUBEXD_VERSION_URL:-https://github.com/MetaCubeX/metacubexd/commits/gh-pages.atom}"
USER_AGENT="SBProxy resource updater"
UPDATE_PROXY="${SBPROXY_UPDATE_PROXY:-}"
SING_BOX="${SING_BOX:-/usr/bin/sing-box}"
DASHBOARD_SELECT="${DASHBOARD_SELECT:-/usr/libexec/sbproxy-dashboard-select}"

if ! mkdir -p "$RUN_DIR"; then
	printf '%s\n' "Failed to prepare SBProxy resource directories." >&2
	exit 1
fi

log() {
	printf '%s %s\n' "$(date "+%Y-%m-%d %H:%M:%S")" "$*" >> "$LOG_PATH"
}

UPDATED_BRANCHES=""
FAILED_BRANCHES=""
CORE_UPDATED=0
DASHBOARD_UPDATED=0

append_result() {
	local current="$1" value="$2"

	if [ -n "$current" ]; then
		printf '%s,%s' "$current" "$value"
	else
		printf '%s' "$value"
	fi
}

mark_updated() {
	UPDATED_BRANCHES="$(append_result "$UPDATED_BRANCHES" "$1")"
}

mark_failed() {
	FAILED_BRANCHES="$(append_result "$FAILED_BRANCHES" "$1")"
}

write_result() {
	local status="$1"

	printf 'status=%s\ncore_updated=%s\ndashboard_updated=%s\nupdated=%s\nfailed=%s\n' \
		"$status" "$CORE_UPDATED" "$DASHBOARD_UPDATED" \
		"$UPDATED_BRANCHES" "$FAILED_BRANCHES" > "$RESULT_PATH"
}

finish() {
	write_result "$1"
	exit "$1"
}

run_curl() {
	if [ -n "$UPDATE_PROXY" ]; then
		/usr/bin/curl --proxy "$UPDATE_PROXY" "$@"
	else
		/usr/bin/curl "$@"
	fi
}

download() {
	local source_url="$1"
	local target_file="$2"

	run_curl -fsSL --compressed --retry 3 --retry-all-errors --retry-delay 1 \
		--connect-timeout 10 --max-time 60 \
		-A "$USER_AGENT" \
		-o "$target_file" "$source_url" && [ -s "$target_file" ]
}

validate_rule_set() {
	[ -x "$SING_BOX" ] &&
		"$SING_BOX" rule-set decompile "$1" -o /dev/null >"/dev/null" 2>&1
}

fetch_release_version() {
	local release_url="$1"
	local effective_url

	effective_url="$(run_curl -fsSL --compressed --retry 3 --retry-all-errors --retry-delay 1 \
		--connect-timeout 10 --max-time 30 \
		-A "$USER_AGENT" -o "/dev/null" -w '%{url_effective}' "$release_url")" || return 1
	local release_version="${effective_url##*/}"
	case "$release_version" in
	''|*[!0-9]*) return 1 ;;
	esac
	printf '%s\n' "$release_version"
}

fetch_feed_version() {
	local feed_url="$1"
	local feed version

	feed="$(run_curl -fsSL --compressed --retry 3 --retry-all-errors --retry-delay 1 \
		--connect-timeout 10 --max-time 30 -A "$USER_AGENT" "$feed_url")" || return 1
	version="$(printf '%s\n' "$feed" | awk -F '[<>]' '
		/<updated>/ {
			version = $3
			gsub(/[-:TZ]/, "", version)
			print version
			exit
		}
	')"
	case "$version" in
	??????????????) case "$version" in *[!0-9]*) return 1 ;; esac ;;
	*) return 1 ;;
	esac
	printf '%s\n' "$version"
}

install_dashboard_archive() {
	local label="$1" source_url="$2" version="$3" target_dir="$4"
	local source_dir="" index

	if ! download "$(versioned_url "$source_url" "$version")" "$TMP_DIR/$label.zip"; then
		log "[$label] Update failed while downloading the dashboard."
		return 1
	elif ! mkdir -p "$TMP_DIR/$label" || \
	   ! unzip -q "$TMP_DIR/$label.zip" -d "$TMP_DIR/$label"; then
		log "[$label] Update failed while extracting the dashboard."
		return 1
	fi
	for index in "$TMP_DIR/$label/index.html" "$TMP_DIR"/$label/*/index.html; do
		if [ -f "$index" ]; then
			source_dir="${index%/index.html}"
			break
		fi
	done
	if [ ! -f "$source_dir/index.html" ]; then
		log "[$label] Update failed: invalid dashboard archive."
		return 1
	fi
	if ! mkdir -p "$(dirname "$target_dir")" ||
	   ! STAGE_DIR="$(mktemp -d "${target_dir}.new.XXXXXX")" ||
	   ! cp -a "$source_dir/." "$STAGE_DIR/"; then
		log "[$label] Update failed while staging the dashboard."
		return 1
	fi
	if ! printf '%s\n' "$version" > "$STAGE_DIR/dashboard.ver"; then
		log "[$label] Update failed while writing its version."
		return 1
	fi
	chmod -R a+rX "$STAGE_DIR"
	if (
		# Finish the replacement before the parent handles an interruption.
		trap '' HUP INT TERM
		rm -rf "$target_dir" && mv "$STAGE_DIR" "$target_dir"
	); then
		log "[$label] Successfully updated."
		return 0
	fi
	log "[$label] Update failed: unable to replace dashboard files."
	return 1
}

versioned_url() {
	case "$1" in
	http://*|https://*) printf '%s?v=%s' "$1" "$2" ;;
	*) printf '%s' "$1" ;;
	esac
}

install_rule_set() {
	local source_file="$1" version="$2" resource="$3"
	mkdir -p "$RESOURCES_DIR" || return 1
	STAGE_DIR="$(mktemp -d "$RESOURCES_DIR/.update.XXXXXX")" || return 1
	cp "$source_file" "$STAGE_DIR/$resource.srs" || return 1
	printf '%s\n' "$version" > "$STAGE_DIR/$resource.ver" || return 1
	chmod 0644 "$STAGE_DIR/$resource.srs" "$STAGE_DIR/$resource.ver" || return 1
	local had_data=0 had_version=0
	if [ -f "$RESOURCES_DIR/$resource.srs" ]; then
		cp "$RESOURCES_DIR/$resource.srs" "$STAGE_DIR/previous.srs" || return 1
		had_data=1
	fi
	if [ -f "$RESOURCES_DIR/$resource.ver" ]; then
		cp "$RESOURCES_DIR/$resource.ver" "$STAGE_DIR/previous.ver" || return 1
		had_version=1
	fi
	(
		# Keep the rollback copies until both renames or their rollback finish.
		trap '' HUP INT TERM
		if mv -f "$STAGE_DIR/$resource.srs" "$RESOURCES_DIR/$resource.srs" &&
		   mv -f "$STAGE_DIR/$resource.ver" "$RESOURCES_DIR/$resource.ver"; then
			exit 0
		fi
		if [ "$had_data" = 1 ]; then mv -f "$STAGE_DIR/previous.srs" "$RESOURCES_DIR/$resource.srs";
		else rm -f "$RESOURCES_DIR/$resource.srs"; fi
		if [ "$had_version" = 1 ]; then mv -f "$STAGE_DIR/previous.ver" "$RESOURCES_DIR/$resource.ver";
		else rm -f "$RESOURCES_DIR/$resource.ver"; fi
		exit 1
	)
}

update_rule_set() {
	local resource="$1" version_url="$2" source_url="$3"
	local version old_version
	if ! version="$(fetch_release_version "$version_url")"; then
		log "[$resource] Failed to get the latest version."
		return 1
	fi
	old_version="$(cat "$RESOURCES_DIR/$resource.ver" 2>/dev/null || echo "NOT FOUND")"
	if [ "$old_version" = "$version" ] && [ -s "$RESOURCES_DIR/$resource.srs" ] &&
	   validate_rule_set "$RESOURCES_DIR/$resource.srs"; then
		log "[$resource] Current version: $version."
		return 0
	fi

	log "[$resource] Local version: $old_version, latest version: $version."
	if ! prepare_stage || ! download "$(versioned_url "$source_url" "$version")" "$TMP_DIR/$resource.srs"; then
		log "[$resource] Update failed while downloading the rule set."
		return 1
	fi
	if ! validate_rule_set "$TMP_DIR/$resource.srs"; then
		log "[$resource] Update failed: invalid binary rule set."
		return 1
	fi
	if ! install_rule_set "$TMP_DIR/$resource.srs" "$version" "$resource"; then
		log "[$resource] Update failed while installing the rule set."
		return 1
	fi
	log "[$resource] Successfully updated."
	CORE_UPDATED=1
	mark_updated "$resource"
}

update_dashboard() {
	local resource="$1" version_url="$2" source_url="$3" target_dir="$4"
	local version old_version
	if [ -e "$target_dir/.etag" ] && rm -f "$target_dir/.etag"; then
		DASHBOARD_UPDATED=1
	fi
	if ! version="$(fetch_feed_version "$version_url")"; then
		log "[$resource] Failed to get the latest version."
		return 1
	fi
	old_version="$(cat "$target_dir/dashboard.ver" 2>/dev/null || echo "NOT FOUND")"
	if [ "$old_version" = "$version" ] && [ -s "$target_dir/index.html" ]; then
		log "[$resource] Current version: $version."
		return 0
	fi

	log "[$resource] Local version: $old_version, latest version: $version."
	prepare_stage && install_dashboard_archive "$resource" "$source_url" "$version" "$target_dir" || return 1
	DASHBOARD_UPDATED=1
	mark_updated "$resource"
}

update_resource() {
	case "$1" in
	geoip_cn) update_rule_set "$1" "$GEOIP_VERSION_URL" "$GEOIP_SOURCE" ;;
	geosite_cn) update_rule_set "$1" "$GEOSITE_VERSION_URL" "$GEOSITE_SOURCE" ;;
	dashboard) update_dashboard "$1" "$DASHBOARD_VERSION_URL" "$DASHBOARD_SOURCE" "$SINGBOX_DASHBOARD_DIR" ;;
	yacd) update_dashboard "$1" "$YACD_VERSION_URL" "$YACD_SOURCE" "$YACD_DASHBOARD_DIR" ;;
	metacubexd) update_dashboard "$1" "$METACUBEXD_VERSION_URL" "$METACUBEXD_SOURCE" "$METACUBEXD_DASHBOARD_DIR" ;;
	esac
}

exec 9>"$RUN_DIR/update_resources.lock"
if ! flock -n 9 > /dev/null 2>&1; then
	log "[RESOURCES] A task is already running."
	exit 2
fi
rm -f "$RESULT_PATH"

TMP_DIR=""
STAGE_DIR=""
prepare_stage() {
	TMP_DIR="$(mktemp -d "$RUN_DIR/resources-update.XXXXXX")" || {
		log "[RESOURCES] Failed to prepare the temporary update directory."
		return 1
	}
}
cleanup() {
	if [ -n "$TMP_DIR" ] && rm -rf -- "$TMP_DIR"; then
		TMP_DIR=""
	fi
	if [ -n "$STAGE_DIR" ] && rm -rf -- "$STAGE_DIR"; then
		STAGE_DIR=""
	fi
	[ -z "$TMP_DIR$STAGE_DIR" ]
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

if [ "$TARGET" = all ] && [ ! -L "$DASHBOARD_DIR" ] && [ -e "$DASHBOARD_DIR/.etag" ] &&
   rm -f "$DASHBOARD_DIR/.etag"; then
	DASHBOARD_UPDATED=1
fi

for resource in $TARGETS; do
	# A cleanup failure must not replace the paths retained for the EXIT trap.
	if [ -n "$TMP_DIR$STAGE_DIR" ]; then
		mark_failed "$resource"
		continue
	fi
	update_resource "$resource" || mark_failed "$resource"
	if ! cleanup; then
		log "[$resource] Failed to remove temporary update files."
	fi
done

if [ "$DASHBOARD_UPDATED" -eq 1 ]; then
	if [ -x "$DASHBOARD_SELECT" ]; then
		"$DASHBOARD_SELECT" || \
			log "[dashboard] Failed to point the active dashboard at the selected UI."
	elif [ ! -e "$DASHBOARD_DIR" ] && [ -s "$SINGBOX_DASHBOARD_DIR/index.html" ]; then
		ln -s "$SINGBOX_DASHBOARD_DIR" "$DASHBOARD_DIR" || \
			log "[dashboard] Failed to point the active dashboard at the official UI."
	fi
fi

if [ -n "$FAILED_BRANCHES" ]; then
	if [ -n "$UPDATED_BRANCHES" ]; then
		log "[RESOURCES] Partially updated ($UPDATED_BRANCHES); failed branches: $FAILED_BRANCHES."
		finish 4
	fi
	log "[RESOURCES] Update failed for: $FAILED_BRANCHES."
	finish 1
fi

if [ -z "$UPDATED_BRANCHES" ]; then
	log "[RESOURCES] You're already at the latest version."
	finish 3
fi

finish 0

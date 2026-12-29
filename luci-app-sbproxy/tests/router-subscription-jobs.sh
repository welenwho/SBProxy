#!/bin/sh
# Exercises the real file.exec deadline and procd worker in a disposable OpenWrt container.
set -eu
[ -f /.dockerenv ] || { echo 'This test requires a disposable OpenWrt container.' >&2; exit 1; }
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
FIXTURE=/tmp/subscription-job-fixture
mkdir -p "$FIXTURE" /var/run/ubus /etc/sbproxy/scripts /usr/libexec
: > "$FIXTURE/events"
cp "$ROOT/root/etc/sbproxy/scripts/update_subscriptions.sh" /etc/sbproxy/scripts/
cp "$ROOT/root/usr/libexec/sbproxy-subscription-update" /usr/libexec/
sed 's|ucode "\$SCRIPTS_DIR/update_subscriptions.uc"|/tmp/subscription-job-fixture/parser|' \
	"$ROOT/root/etc/sbproxy/scripts/update_jobs.sh" > /etc/sbproxy/scripts/update_jobs.sh
cat > "$FIXTURE/parser" <<'SH'
#!/bin/sh
fixture=/tmp/subscription-job-fixture
printf '%s\n' "$$" > "$fixture/pid"
echo parse >> "$fixture/events"
sleep "$(cat "$fixture/delay")"
echo commit >> "$fixture/events"
echo partial-mihomo
exit 3
SH
cat > /etc/init.d/sbproxy <<'SH'
#!/bin/sh
fixture=/tmp/subscription-job-fixture
case "$1" in
running) exit 0 ;;
restart)
	! kill -0 "$(cat "$fixture/pid")" 2>/dev/null || exit 1
	echo restart >> "$fixture/events"
	;;
esac
SH
chmod +x "$FIXTURE/parser" /etc/init.d/sbproxy
ubusd &
bus_pid=$!
trap 'kill ${rpc_pid:-} ${procd_pid:-} "$bus_pid" 2>/dev/null || true' EXIT
for i in $(seq 1 30); do ubus list >/dev/null 2>&1 && break; ucode -e 'sleep(100)'; done
procd -S > "$FIXTURE/procd.log" 2>&1 &
procd_pid=$!
for i in $(seq 1 30); do ubus list service 2>/dev/null | grep -qx service && break; ucode -e 'sleep(100)'; done
rpcd -t 2 > "$FIXTURE/rpcd.log" 2>&1 &
rpc_pid=$!
for i in $(seq 1 30); do ubus list file 2>/dev/null | grep -qx file && break; ucode -e 'sleep(100)'; done

call_update() {
	ubus -t 6 call file exec "{\"command\":\"/etc/sbproxy/scripts/update_subscriptions.sh\",\"params\":[$*]}"
}
code() { jsonfilter -e '@.code'; }
stdout() { jsonfilter -e '@.stdout'; }

echo 4 > "$FIXTURE/delay"
if call_update > "$FIXTURE/expired" 2>&1; then
	echo 'The slow legacy RPC unexpectedly returned before the file.exec deadline.' >&2
	exit 1
fi
grep -Eqi 'timeout|timed out' "$FIXTURE/expired"
[ "$(cat "$FIXTURE/events")" = parse ]
[ "$(call_update '"--start"' | code)" = 2 ]
for i in $(seq 1 50); do grep -qx restart "$FIXTURE/events" && break; ucode -e 'sleep(100)'; done
[ "$(tr '\n' ' ' < "$FIXTURE/events")" = 'parse commit restart ' ]

# The modern entry returns a ticket before parsing finishes and has bounded reads.
echo 3 > "$FIXTURE/delay"
job="$(call_update '"--start"' | stdout)"
case "$job" in ''|*[!A-Za-z0-9]*) exit 1;; esac
[ "$(call_update '"--status","wrong-job"' | code)" = 1 ]
[ "$(call_update "\"--status\",\"$job\"" | stdout)" = pending ]
for i in $(seq 1 60); do
	result="$(call_update "\"--status\",\"$job\"")"
	[ "$(printf '%s\n' "$result" | stdout)" = pending ] || break
	ucode -e 'sleep(100)'
done
[ "$(printf '%s\n' "$result" | code)" = 0 ]
[ "$(printf '%s\n' "$result" | stdout)" = partial-mihomo ]
[ "$(tr '\n' ' ' < "$FIXTURE/events")" = 'parse commit restart parse commit restart ' ]
printf '%s\n' 'Subscription jobs survived the real rpcd deadline, serialized retry, restarted once after parse, and returned the matching warning.'

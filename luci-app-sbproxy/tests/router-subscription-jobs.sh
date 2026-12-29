#!/bin/sh
# Exercises the real file.exec deadline and procd worker in a disposable OpenWrt container.
set -eu
[ -f /.dockerenv ] || { echo 'This test requires a disposable OpenWrt container.' >&2; exit 1; }
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
FIXTURE=/tmp/subscription-job-fixture
JOB_DIR=/var/run/sbproxy-subscription-update
mkdir -p "$FIXTURE" /var/run/ubus /etc/sbproxy/scripts /usr/libexec
rm -f "$FIXTURE/parser-fails" "$FIXTURE/pid"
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
if [ -f "$fixture/parser-fails" ]; then exit 1; fi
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
status_for() { call_update "\"--status\",\"$1\""; }
start_job() { call_update '"--start"' | stdout; }
worker_info() { ubus call service list '{"name":"sbproxy-subscription-update"}'; }
worker_running() {
	[ "$(worker_info | jsonfilter -e '@["sbproxy-subscription-update"].instances.worker.running')" = true ]
}
wait_idle() {
	for i in $(seq 1 60); do
		worker_running || return 0
		ucode -e 'sleep(100)'
	done
	return 1
}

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
wait_idle

# The modern entry returns a ticket before parsing finishes and has bounded reads.
echo 3 > "$FIXTURE/delay"
job="$(start_job)"
case "$job" in ''|*[!A-Za-z0-9]*) exit 1;; esac
[ "$(call_update '"--status","wrong-job"' | code)" = 1 ]
[ "$(status_for "$job" | stdout)" = pending ]
wait_idle
[ "$(tr '\n' ' ' < "$FIXTURE/events")" = 'parse commit restart parse commit restart ' ]

# Let the next job start before LuCI has ever read the first completed result.
touch "$FIXTURE/parser-fails"
next="$(start_job)"
[ -n "$next" ] && [ "$next" != "$job" ]
[ "$(status_for "$next" | stdout)" = pending ]
for i in 1 2; do
	result="$(status_for "$job")"
	[ "$(printf '%s\n' "$result" | code)" = 0 ]
	[ "$(printf '%s\n' "$result" | stdout)" = partial-mihomo ]
done
[ "$(call_update '"--start"' | code)" = 2 ]
wait_idle
[ "$(status_for "$next" | code)" = 1 ]
[ -z "$(status_for "$next" | stdout)" ]
[ "$(status_for "$job" | stdout)" = partial-mihomo ]
[ "$(status_for 'Nonexistent1' | code)" = 1 ]

# Simulate expiry without changing the clock or waiting for the retention period.
touch -t 200001010000 "$JOB_DIR/ticket.$job"
[ "$(status_for "$job" | code)" = 1 ]
[ -z "$(status_for "$job" | stdout)" ]

# A procd worker killed before publishing a result must not remain pending.
rm -f "$FIXTURE/parser-fails" "$FIXTURE/pid"
job="$(start_job)"
for i in $(seq 1 30); do
	[ -s "$FIXTURE/pid" ] && break
	ucode -e 'sleep(100)'
done
[ "$(status_for "$job" | stdout)" = pending ]
worker_pid="$(worker_info | jsonfilter -e '@["sbproxy-subscription-update"].instances.worker.pid')"
kill -KILL "$worker_pid" "$(cat "$FIXTURE/pid")"
wait_idle
[ "$(status_for "$job" | code)" = 1 ]
[ -z "$(status_for "$job" | stdout)" ]
touch "$JOB_DIR/ticket.$job.new"
echo 0 > "$FIXTURE/delay"
final="$(start_job)"
[ -n "$final" ]
wait_idle
[ "$(status_for "$final" | stdout)" = partial-mihomo ]
[ "$(status_for "$job" | code)" = 1 ]
[ "$(status_for "$next" | code)" = 1 ]
[ ! -e "$JOB_DIR/ticket.$job" ] && [ ! -e "$JOB_DIR/ticket.$job.new" ]
printf '%s\n' 'Subscription jobs passed rpcd deadline, busy retry, single restart, interleaved results, expiry, and worker interruption checks.'

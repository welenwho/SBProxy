#!/bin/sh
# Run in a disposable OpenWrt container without network, with this package mounted at /src.
set -eu
[ -f /.dockerenv ] || { echo 'This test requires a disposable OpenWrt container.' >&2; exit 1; }
cd /src
cp root/usr/share/rpcd/ucode/luci.sbproxy /usr/share/rpcd/ucode/
cp root/usr/libexec/sbproxy-node-probe /usr/libexec/
cp root/etc/config/sbproxy_probe /etc/config/
mkdir -p /var/run/sbproxy /tmp/etc /tmp/probe-fixture/bin

cat > /etc/config/sbproxy <<'CONFIG'
config sbproxy 'config'
	option routing_mode 'disabled'
config sbproxy 'infra'
	option mixed_port '5333'
	option dns_port '5333'
	option tun_name 'lo'
config sbproxy 'tailscale'
	option magic_dns '0'
config sbproxy 'server'
CONFIG
for idx in $(seq 1 17); do
	printf "config node 'n%s'\n\toption type 'socks'\n\toption address '127.0.0.1'\n\toption port '1080'\n" "$idx" >> /etc/config/sbproxy
done

cat > /usr/share/rpcd/ucode/probe-fixtures <<'UCODE'
import { readfile } from 'fs';
return {
	'network.interface': { status: { args: { interface: '' }, call: (req) =>
		req.args.interface === 'wan' && readfile('/tmp/probe-fixture/wan') ? { up: false } : {} } },
	'service': { list: { args: { name: '' }, call: () =>
		json(readfile('/tmp/probe-fixture/service') || '{}') } }
};
UCODE

cat > /usr/libexec/sbproxy-random-port <<'SH'
#!/bin/sh
printf '19091\n'
SH
cat > /usr/bin/sing-box <<'SH'
#!/bin/sh
# Ignore TERM to exercise kill-and-reap. No shell child is needed for the fixture.
trap '' TERM
printf '%s\n' "$$" > /tmp/probe-fixture/temp-core-pid
[ ! -f /tmp/probe-fixture/core-exit ] || exit 1
exec sleep 120
SH
cat > /usr/bin/curl <<'SH'
#!/bin/sh
set -eu
fixture=/tmp/probe-fixture
output= format= url= max_time=
while [ "$#" -gt 0 ]; do
	case "$1" in
	-o|--output) output="$2"; shift ;;
	--write-out) format="$2"; shift ;;
	--max-time) max_time="$2"; shift ;;
	http*) url="$1" ;;
	esac
	shift
done
case "$url" in
*/version) [ ! -f "$fixture/not-ready" ] && [ ! -f "$fixture/core-exit" ]; exit ;;
esac
count() {
	flock 9
	value="$(cat "$fixture/active")"
	value=$((value + $1))
	printf '%s\n' "$value" > "$fixture/active"
	if [ "$value" -gt "$(cat "$fixture/peak")" ]; then printf '%s\n' "$value" > "$fixture/peak"; fi
}
count 1 9> "$fixture/count.lock"
trap 'count -1 9> "$fixture/count.lock"' EXIT
[ -n "$max_time" ]
# Slow enough to overlap and to allow the second RPC to arrive first.
duration=250
case "$url" in
*/delay*) [ ! -f "$fixture/slow-nodes" ] || duration=4900 ;;
*) [ ! -f "$fixture/slow-sites" ] || duration=4500 ;;
esac
elapsed="$(ucode -e 'print(min(int(+ARGV[0] * 1000), int(ARGV[1])))' -- "$max_time" "$duration")"
ucode -e 'sleep(int(ARGV[0]))' -- "$elapsed"
if [ "$elapsed" -lt "$duration" ]; then
	case "$url" in
	*/delay*) exit 28 ;;
	*) format="$(printf '%s' "$format" | sed -e 's/%{http_code}/000/' -e 's/%{time_appconnect}/0.000000/' -e 's/%{time_total}/4.000000/' -e 's/%{exitcode}/28/')"
	   printf '%b' "$format"; exit 28 ;;
	esac
fi
case "$url" in
*/probe-0/delay*) [ -f "$fixture/fast-first-node" ] || exit 28; printf '{"delay":21}\n' > "$output" ;;
*/delay*) printf '{"delay":21}\n' > "$output" ;;
*)
	if [ -f "$fixture/proxy-error" ]; then
		format="$(printf '%s' "$format" | sed -e 's/%{http_code}/000/' -e 's/%{time_appconnect}/0.000000/' -e 's/%{time_total}/9.000000/' -e 's/%{exitcode}/28/')"
	else
		http_code=503
		[ ! -f "$fixture/slow-sites" ] || http_code=200
		format="$(printf '%s' "$format" | sed -e "s/%{http_code}/$http_code/" -e 's/%{time_appconnect}/0.021000/' -e 's/%{time_total}/0.050000/' -e 's/%{exitcode}/0/')"
	fi
	printf '%b' "$format"
	;;
esac
SH
chmod +x /usr/bin/sing-box /usr/bin/curl /usr/libexec/sbproxy-random-port
cat > /tmp/probe-fixture/bin/ip <<'SH'
#!/bin/sh
[ "$1" != '-6' ] || [ ! -f /tmp/probe-fixture/default-v6 ] || printf 'default via fe80::1 dev eth0\n'
SH
cat > /tmp/probe-fixture/bin/nft <<'SH'
#!/bin/sh
[ ! -f /tmp/probe-fixture/no-nft ] || exit 1
[ ! -f /tmp/probe-fixture/no-hook ] || { printf 'table inet sing-box\n'; exit 0; }
printf 'table inet sing-box\nchain prerouting { type nat hook prerouting priority dstnat; }\n'
SH
cat > /tmp/probe-fixture/bin/nslookup <<'SH'
#!/bin/sh
[ ! -f /tmp/probe-fixture/dns-error ] || exit 1
printf 'Server: 127.0.0.1\nAddress: 127.0.0.1:53\n\nName: example.com\nAddress: 2606:4700::1\n'
SH
chmod +x /tmp/probe-fixture/bin/ip /tmp/probe-fixture/bin/nft /tmp/probe-fixture/bin/nslookup
export PATH="/tmp/probe-fixture/bin:$PATH"

mkdir -p /var/run/ubus
ubusd &
ubus_pid=$!
trap 'kill ${rpcd_pid:-} "$ubus_pid" 2>/dev/null || true' EXIT
for i in $(seq 1 30); do [ ! -S /var/run/ubus/ubus.sock ] || break; ucode -e 'sleep(100)'; done
rpcd &
rpcd_pid=$!
for i in $(seq 1 30); do ubus list luci.sbproxy 2>/dev/null | grep -q luci.sbproxy && break; ucode -e 'sleep(100)'; done

rpc() { ubus -t 20 call luci.sbproxy "$@"; }
value() { jsonfilter -e "$1"; }
peak_reset() { printf '0\n' > /tmp/probe-fixture/peak; printf '0\n' > /tmp/probe-fixture/active; }
peak_is() { [ "$(cat /tmp/probe-fixture/peak)" -eq "$1" ]; }
clean_probes() {
	[ "$(cat /tmp/probe-fixture/active)" -eq 0 ] &&
	[ -z "$(find /var/run -maxdepth 1 -name 'sbproxy-node-probe.*')" ] &&
	! kill -0 "$(cat /tmp/probe-fixture/temp-core-pid)" 2>/dev/null
}

# Missing option and an entirely missing package both use the legacy limits.
mv /etc/config/sbproxy_probe /tmp/probe-fixture/settings
settings="$(rpc probe_settings)"
[ "$(printf '%s' "$settings" | value '@.node_batch_size')" = '16' ]
[ "$(printf '%s' "$settings" | value '@.connection_batch_size')" = '6' ]
mv /tmp/probe-fixture/settings /etc/config/sbproxy_probe

peak_reset
rpc connection_check '{"site":"all","offset":0}' > /tmp/probe-fixture/result
peak_is 6
[ "$(jsonfilter -i /tmp/probe-fixture/result -e '@.results[0].http_code')" = '503' ]
[ "$(jsonfilter -i /tmp/probe-fixture/result -e '@.results[0].transport_connected')" = 'true' ]

session_a="$(ubus call session create | value '@.ubus_rpc_session')"
session_b="$(ubus call session create | value '@.ubus_rpc_session')"
[ -n "$session_a" ] && [ -n "$session_b" ] && [ "$session_a" != "$session_b" ]
nodes='{"nodes":["n1","n2","n3","n4","n5","n6","n7","n8","n9","n10","n11","n12","n13","n14","n15","n16"]}'
peak_reset
rpc node_latency_test "{\"ubus_rpc_session\":\"$session_a\",\"batched\":true,${nodes#\{}" > /tmp/probe-fixture/node-result &
running=$!
for i in $(seq 1 40); do [ -n "$(find /var/run -maxdepth 1 -name 'sbproxy-node-probe.*')" ] && break; ucode -e 'sleep(30)'; done
# This is a second client of the same rpcd, while the first request is active.
[ "$(rpc node_latency_test "{\"ubus_rpc_session\":\"$session_b\",\"nodes\":[\"n1\"]}" | value '@.error')" = 'probe_busy' ]
[ "$(rpc connection_check '{"site":"all","offset":0}' | value '@.error')" = 'probe_busy' ]
wait "$running"
peak_is 16
clean_probes
[ "$(jsonfilter -i /tmp/probe-fixture/node-result -e '@.results[0].state')" = 'timeout' ]
[ "$(jsonfilter -i /tmp/probe-fixture/node-result -e '@.results[15].latency_ms')" = '21' ]

# Saving the mode is independent of unrelated SBProxy configuration staging.
uci set sbproxy.config.fixture_pending=uncommitted
rpc probe_low_memory_set '{"enabled":"1"}' | value '@.low_memory' | grep -x true
! grep -q fixture_pending /etc/config/sbproxy
uci -q revert sbproxy
peak_reset
[ "$(rpc node_latency_test "{\"batched\":true,${nodes#\{}" | value '@.error')" = 'batch_too_large' ]
peak_is 0
rpc node_latency_test '{"nodes":["n1","n2","n3","n4"],"batched":true}' > /tmp/probe-fixture/node-result
peak_is 4
clean_probes

peak_reset
rpc connection_check '{"site":"all"}' > /tmp/probe-fixture/result
peak_is 2
[ "$(jsonfilter -i /tmp/probe-fixture/result -e '@.results[5].site')" = 'youtube' ]
for offset in 0 2 4; do
	rpc connection_check "{\"site\":\"all\",\"offset\":$offset}" > /tmp/probe-fixture/result
	[ -z "$(jsonfilter -i /tmp/probe-fixture/result -e '@.results[2].site')" ]
	if [ "$offset" -lt 4 ]; then
		[ "$(jsonfilter -i /tmp/probe-fixture/result -e '@.next_offset')" -eq "$((offset + 2))" ]
	fi
done
peak_is 2

# Startup timeout and curl timeout both release the port, temporary directory and lock.
touch /tmp/probe-fixture/not-ready
[ "$(rpc node_latency_test '{"nodes":["n1"]}' | value '@.results[0].error.code')" = 'runtime_timeout' ]
clean_probes
rm /tmp/probe-fixture/not-ready
[ "$(rpc node_latency_test '{"nodes":["n1"]}' | value '@.results[0].error.code')" = 'delay_timeout' ]
clean_probes

touch /tmp/probe-fixture/core-exit
[ "$(rpc node_latency_test '{"nodes":["n1"]}' | value '@.results[0].error.code')" = 'runtime_launch_failed' ]
clean_probes
rm /tmp/probe-fixture/core-exit

# The worker still cleans up after the triggering ubus client stops waiting.
touch /tmp/probe-fixture/not-ready
if ubus -t 1 call luci.sbproxy node_latency_test '{"nodes":["n1"]}' >/dev/null 2>&1; then exit 1; fi
[ "$(rpc connection_check '{"site":"google"}' | value '@.error')" = 'probe_busy' ]
for i in $(seq 1 50); do clean_probes && break; ucode -e 'sleep(100)'; done
clean_probes
rm /tmp/probe-fixture/not-ready

check() {
	[ "$(jsonfilter -i /tmp/probe-fixture/diagnostic -e "@.checks[@.id=\"$1\"].reason")" = "$2" ]
}
diagnose() { rpc network_diagnostics > /tmp/probe-fixture/diagnostic; }
diagnose
check wan wan_unavailable
check default_route default_route_missing
check client_core role_disabled
check dnsmasq proxy_disabled
check tun proxy_disabled

uci set sbproxy.tailscale.enabled=1
uci commit sbproxy
diagnose
check client_core core_stopped
check proxy proxy_disabled

uci set sbproxy.config.routing_mode=global
uci set sbproxy.config.main_node=n1
uci commit sbproxy
printf "config dnsmasq 'basic'\n" > /etc/config/dhcp
printf 'conf-dir=/tmp/probe-fixture\n' > /tmp/etc/dnsmasq.conf.basic
printf 1 > /tmp/probe-fixture/wan
touch /tmp/probe-fixture/default-v6 /tmp/probe-fixture/no-hook /tmp/probe-fixture/dns-error
diagnose
check wan wan_down
check default_route default_route_present
check dnsmasq dnsmasq_redirect_missing
check local_dns dns_lookup_failed
check tun tun_rules_missing
check proxy core_not_ready

mkdir -p /tmp/probe-fixture/dnsmasq-sbproxy.d
printf 'conf-dir=/tmp/probe-fixture/dnsmasq-sbproxy.d\n' > /tmp/probe-fixture/dnsmasq-sbproxy.conf
printf 'no-resolv\nserver=127.0.0.1#5333\n' > /tmp/probe-fixture/dnsmasq-sbproxy.d/redirect-dns.conf
rm /tmp/probe-fixture/no-hook /tmp/probe-fixture/dns-error
printf '{"inbounds":[{"type":"direct","listen_port":5333}]}\n' > /var/run/sbproxy/sing-box-c.json
cp /usr/sbin/dnsmasq /tmp/probe-fixture/sing-box
/tmp/probe-fixture/sing-box --keep-in-foreground --user=root --port=5333 --conf-file=/dev/null \
	--addn-hosts /var/run/sbproxy/sing-box-c.json > /tmp/probe-fixture/core-log 2>&1 &
core_pid=$!
ucode -e 'sleep(100)'
if ! kill -0 "$core_pid" 2>/dev/null; then cat /tmp/probe-fixture/core-log >&2; exit 1; fi
printf '{"sbproxy":{"instances":{"sing-box-c":{"running":true,"pid":%s}}}}\n' "$core_pid" > /tmp/probe-fixture/service
diagnose
check client_core core_listening
ucode /etc/sbproxy/scripts/check_core_health.uc snapshot > /tmp/probe-fixture/health-plan
ucode /etc/sbproxy/scripts/check_core_health.uc check /tmp/probe-fixture/health-plan | grep -q "sing-box-c:$core_pid:"
check dnsmasq dnsmasq_redirect_present
check local_dns dns_resolved
check tun tun_rules_present
check proxy proxy_http_response
[ "$(jsonfilter -i /tmp/probe-fixture/diagnostic -e '@.checks[@.id="proxy"].http_code')" = '503' ]
uci set sbproxy.infra.mixed_port=5330
uci commit sbproxy
diagnose
check client_core missing_listener
check proxy core_not_ready
uci set sbproxy.infra.mixed_port=5333
uci commit sbproxy
touch /tmp/probe-fixture/proxy-error
diagnose
check proxy proxy_timeout
kill "$core_pid"

echo 'SBProxy RPC concurrency, cleanup, old settings and layered diagnosis passed'

if [ "${SBPROXY_LEGACY_PROBE_FIXTURES:-}" = '1' ]; then
	rm /tmp/probe-fixture/proxy-error
	touch /tmp/probe-fixture/fast-first-node
	legacy_nodes="${nodes%\]\}},\"n17\"]}"
	fixture_result() {
		name="$1"; shift
		# The fixture host feeds these real replies and timings into the old LuCI JS.
		before="$(cut -d ' ' -f 1 /proc/uptime)"
		rpc "$@" > /tmp/probe-fixture/legacy-result
		after="$(cut -d ' ' -f 1 /proc/uptime)"
		ucode -e 'import { readfile } from "fs";
			print(sprintf("COMPAT_REPLY %J\n", { name: ARGV[0], ms: int((+ARGV[2] - +ARGV[1]) * 1000),
				reply: json(readfile("/tmp/probe-fixture/legacy-result")) }));' -- "$name" "$before" "$after"
	}

	rpc probe_low_memory_set '{"enabled":"0"}' >/dev/null
	peak_reset
	fixture_result nodes-normal node_latency_test "$legacy_nodes"
	peak_is 16
	clean_probes

	rpc probe_low_memory_set '{"enabled":"1"}' >/dev/null
	peak_reset
	touch /tmp/probe-fixture/slow-sites
	fixture_result websites-low connection_check '{"site":"all"}'
	peak_is 2
	[ "$(cat /tmp/probe-fixture/active)" -eq 0 ]
	rm /tmp/probe-fixture/slow-sites

	peak_reset
	touch /tmp/probe-fixture/slow-nodes
	fixture_result nodes-low node_latency_test "$legacy_nodes"
	peak_is 4
	clean_probes
fi

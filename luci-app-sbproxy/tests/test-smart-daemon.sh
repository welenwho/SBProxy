#!/bin/sh
# Run with OpenWrt ucode. Mock only curl; execute the real daemon and scoring module.
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
TMP="$(mktemp -d)"
pid=''
trap '[ -z "$pid" ] || kill "$pid" 2>/dev/null || :; rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"
# With Yacd or MetaCubeXD the API is the dashboard's and needs its secret.
cat > "$TMP/plan.json" <<'JSON'
{"api_port":19090,"api_secret":"dash'secret","probe_port":19091,"probe_tag":"probe","log_path":"LOG_PATH","groups":[{"tag":"main-out","nodes":["low latency","high bandwidth"],"fallback":"fallback","bandwidth":true}]}
JSON
sed -i.bak "s|LOG_PATH|$TMP/sing-box.log|" "$TMP/plan.json"
sed 's|"api_secret":"dash.secret",||' "$TMP/plan.json" > "$TMP/no-secret.json"
# A user session timeout is read from the log; probe traffic is ignored.
cat > "$TMP/sing-box.log" <<'LOG'
ERROR [1 2.0s] inbound/redirect[redirect-in]: process connection from 192.168.1.2:50000: outbound/vless[low latency]: dial tcp 192.0.2.1:443: i/o timeout
ERROR [2 2.0s] outbound/vless[high bandwidth]: dial tcp 192.0.2.2:443: i/o timeout
LOG
cat > "$TMP/bin/curl" <<'MOCK'
#!/bin/sh
url=''
data=''
auth=''
read_proxy=0
for arg do
 url="$arg"
 case "$arg" in
  *'"name"'*) data="$arg" ;;
  'Authorization: '*) auth="$arg" ;;
  *'%{http_code}'*) read_proxy=1 ;;
 esac
done
[ "${MOCK_DOWN:-0}" != 1 ] || exit 7
case "$url" in
 http://127.0.0.1:19090/*) [ "$auth" = "Authorization: Bearer dash'secret" ] || exit 22 ;;
esac
case "$url" in
 *'/delay?'*)
  case "$url" in *high%20bandwidth*) echo '{"delay":400}';; *) echo '{"delay":80}';; esac ;;
 *'/proxies/probe') printf '%s\n' "$data" > "$MOCK_TMP/probe" ;;
 *'/proxies/main-out')
  if [ "$read_proxy" = 1 ]; then
   printf '{"now":"%s"}\n200' "${MOCK_CURRENT:-fallback}"
  else
   printf '%s\n' "$data" >> "$MOCK_TMP/switches"
  fi ;;
 *'/proxies/fallback') printf '{"now":"low latency"}\n200' ;;
 *'speed.cloudflare.com/__down?bytes=4194304')
  # Fast but distant: 4 MiB in 0.4 s after the first byte. Slow: a partial
  # download cut off by --max-time, which curl reports as exit 28.
  case "$(cat "$MOCK_TMP/probe")" in
   *high*) printf '4194304 0.600 1.000' ;;
   *) printf '80000 0.200 8.200'; exit 28 ;;
  esac ;;
 *) exit 22 ;;
esac
MOCK
chmod +x "$TMP/bin/curl"
PATH="$TMP/bin:$PATH" MOCK_TMP="$TMP" ucode -L "$ROOT/root/etc/sbproxy/scripts" \
 "$ROOT/root/etc/sbproxy/scripts/smart_select.uc" "$TMP/plan.json" >"$TMP/log" 2>&1 &
pid=$!
sleep 2
kill "$pid" 2>/dev/null || :
wait "$pid" 2>/dev/null || :
pid=''
cat "$TMP/log"
grep -q 'high bandwidth' "$TMP/switches"
grep -q 'speed_checked' "$TMP/plan.json.status"
# Partial downloads are timed after the first byte: 80000 B / 8 s and 4 MiB / 0.4 s.
ucode -e "import { readfile } from 'fs';
const s = json(readfile('$TMP/plan.json.status'))['main-out'].samples;
exit(s['low latency'].session_failures === 1 && s['high bandwidth'].session_failures === 0 &&
	int(s['low latency'].speed + 0.5) === 10000 && int(s['high bandwidth'].speed + 0.5) === 10485760 ? 0 : 1);"
# An unavailable API must never issue a switch.
: > "$TMP/switches"
PATH="$TMP/bin:$PATH" MOCK_TMP="$TMP" MOCK_DOWN=1 ucode -L "$ROOT/root/etc/sbproxy/scripts" \
 "$ROOT/root/etc/sbproxy/scripts/smart_select.uc" "$TMP/plan.json" >"$TMP/down-log" 2>&1 &
pid=$!
sleep 1
kill "$pid" 2>/dev/null || :
wait "$pid" 2>/dev/null || :
pid=''
[ ! -s "$TMP/switches" ]
# Without the secret the dashboard API rejects every call, so nothing switches.
PATH="$TMP/bin:$PATH" MOCK_TMP="$TMP" ucode -L "$ROOT/root/etc/sbproxy/scripts" \
 "$ROOT/root/etc/sbproxy/scripts/smart_select.uc" "$TMP/no-secret.json" >"$TMP/no-secret-log" 2>&1 &
pid=$!
sleep 1
kill "$pid" 2>/dev/null || :
wait "$pid" 2>/dev/null || :
pid=''
[ ! -s "$TMP/switches" ]

# Real warn-level AnyTLS remote network unreachable + noise filtering:
# only the active node accumulates session failures, not direct/probe/reset noise.
cat > "$TMP/unreach-plan.json" <<'JSON'
{"api_port":19090,"api_secret":"dash'secret","probe_port":19091,"probe_tag":"probe","log_path":"LOG_PATH","groups":[{"tag":"main-out","nodes":["low latency","high bandwidth"],"fallback":"fallback","bandwidth":false}]}
JSON
sed -i.bak "s|LOG_PATH|$TMP/unreach.log|" "$TMP/unreach-plan.json"
cat > "$TMP/unreach.log" <<'LOG'
ERROR [3413323728 174ms] connection: connection download closed: remote: open connection to [2001:4860:482c:e00::]:443 using outbound/direct[sbp-node-direct]: dial tcp [2001:4860:482c:e00::]:443: connect: network is unreachable
ERROR [3413323729 5ms] connection: open connection to [2001:db8::1]:443 using outbound/direct[direct-out]: dial tcp [2001:db8::1]:443: connect: network is unreachable
ERROR [3413323730 5ms] connection: connection upload closed: read tcp 192.168.4.1:5330->192.168.4.10:50000: connection reset by peer
DEBUG [3413323731 0ms] router: connection closed: rejected
ERROR [3413323732 2ms] outbound/vless[high bandwidth]: dial tcp [2001:4860::1]:443: network is unreachable
LOG
: > "$TMP/switches"
PATH="$TMP/bin:$PATH" MOCK_TMP="$TMP" MOCK_CURRENT='low latency' ucode -L "$ROOT/root/etc/sbproxy/scripts" \
 "$ROOT/root/etc/sbproxy/scripts/smart_select.uc" "$TMP/unreach-plan.json" >"$TMP/unreach-out" 2>&1 &
pid=$!
sleep 2
[ ! -s "$TMP/switches" ]
ucode -e "import { readfile } from 'fs';
const s = json(readfile('$TMP/unreach-plan.json.status'))['main-out'].samples;
exit(s['low latency'].session_failures === 1 && s['high bandwidth'].session_failures === 0 ? 0 : 1);"
# A second cycle of remote network-unreachable failures must switch away from
# the active node even though its HTTPS probe latency (80ms) beats backup (400ms).
printf '%s\n' 'ERROR [3413323799 180ms] connection: connection download closed: remote: open connection to [2001:4860:482c:e00::]:443 using outbound/direct[sbp-node-direct]: dial tcp [2001:4860:482c:e00::]:443: connect: network is unreachable' >> "$TMP/unreach.log"
sleep 11
kill "$pid" 2>/dev/null || :
wait "$pid" 2>/dev/null || :
pid=''
cat "$TMP/unreach-out"
grep -q 'high bandwidth' "$TMP/switches"

# Multi-group (anytls + socks) at warn level: remote: network is unreachable
# attributes strictly to active anytls node (including fallback unwrap), triggers
# failover only on the anytls group, and never touches the socks group.
cat > "$TMP/multi-plan.json" <<'JSON'
{"api_port":19090,"api_secret":"dash'secret","probe_port":19091,"probe_tag":"probe","log_path":"LOG_PATH","node_types":{"welen-a":"anytls","welen-b":"anytls","happeny-a":"socks","happeny-b":"socks"},"external_node_types":{"fixed-wg":"wireguard"},"groups":[{"tag":"welen","nodes":["welen-a","welen-b"],"fallback":"welen-fb","bandwidth":false},{"tag":"happeny","nodes":["happeny-a","happeny-b"],"fallback":"happeny-fb","bandwidth":false}]}
JSON
sed -i.bak "s|LOG_PATH|$TMP/multi.log|" "$TMP/multi-plan.json"
cat > "$TMP/multi.log" <<'LOG'
ERROR [3413323728 174ms] connection: connection download closed: remote: open connection to [2001:4860:482c:e00::]:443 using outbound/direct[sbp-node-direct]: dial tcp [2001:4860:482c:e00::]:443: connect: network is unreachable
LOG
cat > "$TMP/bin/curl" <<'MOCK'
#!/bin/sh
url=''
data=''
auth=''
read_proxy=0
for arg do
 url="$arg"
 case "$arg" in
  *'"name"'*) data="$arg" ;;
  'Authorization: '*) auth="$arg" ;;
  *'%{http_code}'*) read_proxy=1 ;;
 esac
done
case "$url" in
 http://127.0.0.1:19090/*) [ "$auth" = "Authorization: Bearer dash'secret" ] || exit 22 ;;
esac
case "$url" in
 *'/delay?'*)
  case "$url" in
   *welen-a*) echo '{"delay":50}' ;;
   *welen-b*) echo '{"delay":250}' ;;
   *happeny-a*) echo '{"delay":60}' ;;
   *happeny-b*) echo '{"delay":250}' ;;
   *) echo '{"delay":100}' ;;
  esac ;;
 *'/proxies/welen')
  if [ "$read_proxy" = 1 ]; then
   printf '{"now":"%s"}\n200' "${MOCK_WELEN:-welen-a}"
  else
   printf 'welen:%s\n' "$data" >> "$MOCK_TMP/multi-switches"
  fi ;;
 *'/proxies/welen-fb') printf '{"now":"welen-a"}\n200' ;;
 *'/proxies/happeny')
  if [ "$read_proxy" = 1 ]; then
   printf '{"now":"happeny-a"}\n200'
  else
   printf 'happeny:%s\n' "$data" >> "$MOCK_TMP/multi-switches"
  fi ;;
 *) exit 22 ;;
esac
MOCK
chmod +x "$TMP/bin/curl"
: > "$TMP/multi-switches"
PATH="$TMP/bin:$PATH" MOCK_TMP="$TMP" \
 ucode -L "$ROOT/root/etc/sbproxy/scripts" \
 "$ROOT/root/etc/sbproxy/scripts/smart_select.uc" "$TMP/multi-plan.json" >"$TMP/multi-out" 2>&1 &
pid=$!
sleep 2
[ ! -s "$TMP/multi-switches" ]
ucode -e "import { readfile } from 'fs';
const st = json(readfile('$TMP/multi-plan.json.status'));
exit(st.welen.samples['welen-a'].session_failures === 1 && st.happeny.samples['happeny-a'].session_failures === 0 ? 0 : 1);"
printf '%s\n' 'ERROR [3413323799 180ms] connection: connection download closed: remote: open connection to [2001:4860:482c:e00::]:443 using outbound/direct[sbp-node-direct]: dial tcp [2001:4860:482c:e00::]:443: connect: network is unreachable' >> "$TMP/multi.log"
sleep 11
kill "$pid" 2>/dev/null || :
wait "$pid" 2>/dev/null || :
pid=''
cat "$TMP/multi-out"
grep -q 'welen:.*welen-b' "$TMP/multi-switches"
! grep -q 'happeny:' "$TMP/multi-switches"
ucode -e "import { readfile } from 'fs';
const st = json(readfile('$TMP/multi-plan.json.status'));
exit(st.happeny.samples['happeny-a'].session_failures === 0 ? 0 : 1);"

# Two active anytls groups at warn level: ambiguous remote: error blames neither.
sed 's|"happeny-a":"socks"|"happeny-a":"anytls"|' "$TMP/multi-plan.json" > "$TMP/multi-ambig.json"
cat > "$TMP/multi.log" <<'LOG'
ERROR [3413323801 174ms] connection: connection download closed: remote: open connection to [2001:4860:482c:e00::]:443 using outbound/direct[sbp-node-direct]: dial tcp [2001:4860:482c:e00::]:443: connect: network is unreachable
LOG
: > "$TMP/multi-switches"
PATH="$TMP/bin:$PATH" MOCK_TMP="$TMP" \
 ucode -L "$ROOT/root/etc/sbproxy/scripts" \
 "$ROOT/root/etc/sbproxy/scripts/smart_select.uc" "$TMP/multi-ambig.json" >"$TMP/multi-ambig-out" 2>&1 &
pid=$!
sleep 2
kill "$pid" 2>/dev/null || :
wait "$pid" 2>/dev/null || :
pid=''
[ ! -s "$TMP/multi-switches" ]
ucode -e "import { readfile } from 'fs';
const st = json(readfile('$TMP/multi-ambig.json.status'));
exit(st.welen.samples['welen-a'].session_failures === 0 && st.happeny.samples['happeny-a'].session_failures === 0 ? 0 : 1);"

# Fallback-state active node unwrap: welen -> welen-fb -> welen-a (anytls) receives session_failures=1.
cat > "$TMP/multi.log" <<'LOG'
ERROR [3413323802 174ms] connection: connection download closed: remote: open connection to [2001:4860:482c:e00::]:443 using outbound/direct[sbp-node-direct]: dial tcp [2001:4860:482c:e00::]:443: connect: network is unreachable
LOG
PATH="$TMP/bin:$PATH" MOCK_TMP="$TMP" \
 MOCK_WELEN=welen-fb \
 ucode -L "$ROOT/root/etc/sbproxy/scripts" \
 "$ROOT/root/etc/sbproxy/scripts/smart_select.uc" "$TMP/multi-plan.json" >"$TMP/multi-fb-out" 2>&1 &
pid=$!
sleep 2
kill "$pid" 2>/dev/null || :
wait "$pid" 2>/dev/null || :
pid=''
ucode -e "import { readfile } from 'fs';
const st = json(readfile('$TMP/multi-plan.json.status'));
exit(st.welen.samples['welen-a'].session_failures === 1 && st.happeny.samples['happeny-a'].session_failures === 0 ? 0 : 1);"

echo 'Smart daemon integration passed: throughput selection, session log, unreachable remote failover, multi-group protocol attribution, fallback unwrap, private probing, API secret, API outage'

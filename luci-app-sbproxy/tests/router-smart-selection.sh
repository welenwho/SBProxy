#!/bin/sh
# Run in disposable OpenWrt container; no service or host UCI is changed.
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
SCRIPTS="$ROOT/root/etc/sbproxy/scripts"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/uci" /usr/libexec
cp "$ROOT/root/usr/libexec/sbproxy-random-port" /usr/libexec/sbproxy-random-port
chmod +x /usr/libexec/sbproxy-random-port
cp "$ROOT/root/usr/share/sbproxy/defaults/sbproxy" "$TMP/uci/sbproxy"
cfg() { uci -q -c "$TMP/uci" "$@"; }
cfg set sbproxy.infra.clash_api_port=19090
cfg set sbproxy.config.routing_mode=global
cfg set sbproxy.config.main_node=urltest
cfg set sbproxy.config.main_urltest_smart=1
for id in a b; do
 cfg set sbproxy.$id=node
 cfg set sbproxy.$id.type=socks
 cfg set sbproxy.$id.label="node-$id"
 cfg set sbproxy.$id.address=192.0.2.1
 cfg set sbproxy.$id.port=1080
 cfg add_list sbproxy.config.main_urltest_nodes="$id"
done
cfg commit sbproxy
render() {
 SBPROXY_UCI_CONFIG_DIR="$TMP/uci" SBPROXY_CLIENT_CONFIG_PATH="$TMP/$1.json" \
 ucode -S -L "$SCRIPTS" "$SCRIPTS/generate_client.uc"
}
render main
cfg set sbproxy.config.routing_mode=custom
cfg set sbproxy.config.main_node=nil
cfg set sbproxy.smart=routing_node
cfg set sbproxy.smart.enabled=1
cfg set sbproxy.smart.node=urltest
cfg set sbproxy.smart.urltest_smart=1
cfg add_list sbproxy.smart.urltest_nodes=a
cfg add_list sbproxy.smart.urltest_nodes=b
cfg set sbproxy.routing.default_outbound=smart
cfg commit sbproxy
render custom
cfg set sbproxy.smart.urltest_smart=0
cfg commit sbproxy
render ordinary
# Yacd moves the Clash API to the dashboard port; the selector must follow it.
dashboard_index=/etc/sbproxy/dashboard/index.html
created_index=''
if [ ! -e "$dashboard_index" ]; then
 mkdir -p "${dashboard_index%/*}"
 echo '<html></html>' > "$dashboard_index"
 created_index=1
fi
cfg set sbproxy.smart.urltest_smart=1
cfg set sbproxy.config.dashboard_enabled=1
cfg set sbproxy.config.dashboard_ui=yacd
cfg set sbproxy.config.dashboard_port=19095
cfg set sbproxy.config.dashboard_secret=dashboard-secret
cfg commit sbproxy
render dashboard
cfg set sbproxy.fixed=routing_node
cfg set sbproxy.fixed.enabled=1
cfg set sbproxy.fixed.node=a
cfg set sbproxy.routing.default_outbound=fixed
cfg delete sbproxy.smart
cfg commit sbproxy
render yacd-fixed
cfg set sbproxy.config.dashboard_ui=metacubexd
cfg commit sbproxy
render metacubexd-fixed
cfg set sbproxy.config.dashboard_ui=singbox
cfg commit sbproxy
render native-fixed
cfg set sbproxy.config.dashboard_ui=yacd
cfg set sbproxy.config.dashboard_secret=''
cfg commit sbproxy
render unconfigured-secret
cfg set sbproxy.config.dashboard_secret=dashboard-secret
cfg set sbproxy.config.dashboard_enabled=0
cfg commit sbproxy
render dashboard-off
# Multi-group mixed protocols (anytls + socks/wireguard) plus external non-smart node.
cfg set sbproxy.at1=node
cfg set sbproxy.at1.type=anytls
cfg set sbproxy.at1.label='at-1'
cfg set sbproxy.at1.address=192.0.2.10
cfg set sbproxy.at1.port=443
cfg set sbproxy.at1.password='secret1'
cfg set sbproxy.at1.tls=1
cfg set sbproxy.at2=node
cfg set sbproxy.at2.type=anytls
cfg set sbproxy.at2.label='at-2'
cfg set sbproxy.at2.address=192.0.2.11
cfg set sbproxy.at2.port=443
cfg set sbproxy.at2.password='secret2'
cfg set sbproxy.at2.tls=1
cfg set sbproxy.at_ext=node
cfg set sbproxy.at_ext.type=anytls
cfg set sbproxy.at_ext.label='at-ext'
cfg set sbproxy.at_ext.address=192.0.2.12
cfg set sbproxy.at_ext.port=443
cfg set sbproxy.at_ext.password='secret3'
cfg set sbproxy.at_ext.tls=1
cfg set sbproxy.welen=routing_node
cfg set sbproxy.welen.enabled=1
cfg set sbproxy.welen.label='welen'
cfg set sbproxy.welen.node=urltest
cfg set sbproxy.welen.urltest_smart=1
cfg add_list sbproxy.welen.urltest_nodes=at1
cfg add_list sbproxy.welen.urltest_nodes=at2
cfg set sbproxy.happeny=routing_node
cfg set sbproxy.happeny.enabled=1
cfg set sbproxy.happeny.label='happeny'
cfg set sbproxy.happeny.node=urltest
cfg set sbproxy.happeny.urltest_smart=1
cfg add_list sbproxy.happeny.urltest_nodes=a
cfg add_list sbproxy.happeny.urltest_nodes=b
cfg set sbproxy.routing.default_outbound=welen
cfg commit sbproxy
render multi-proto
cfg set sbproxy.ext_anytls=routing_node
cfg set sbproxy.ext_anytls.enabled=1
cfg set sbproxy.ext_anytls.label='ext-anytls'
cfg set sbproxy.ext_anytls.node=at_ext
cfg commit sbproxy
render multi-proto-ext
[ -z "$created_index" ] || rm -f "$dashboard_index"
ucode -L "$SCRIPTS" "$ROOT/tests/smart-score.uc"
ucode "$ROOT/tests/check-smart-config.uc" "$TMP/main.json" "$TMP/custom.json" "$TMP/ordinary.json" \
 "$TMP/dashboard.json" "$TMP/yacd-fixed.json" "$TMP/metacubexd-fixed.json" "$TMP/native-fixed.json" \
 "$TMP/unconfigured-secret.json" "$TMP/dashboard-off.json" "$TMP/multi-proto.json" "$TMP/multi-proto-ext.json"
if [ -n "${SING_BOX:-}" ]; then
 "$SING_BOX" check -c "$TMP/main.json"
 "$SING_BOX" check -c "$TMP/custom.json"
 "$SING_BOX" check -c "$TMP/ordinary.json"
 "$SING_BOX" check -c "$TMP/dashboard.json"
 "$SING_BOX" check -c "$TMP/multi-proto.json"
 "$SING_BOX" check -c "$TMP/multi-proto-ext.json"
fi

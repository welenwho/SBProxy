#!/bin/sh
# Isolated OpenWrt config generation and optional sing-box check for DNS strategy
# translation (custom dns_rule + non-custom proxy_dns_ipv4_only).
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
SCRIPTS="$ROOT/root/etc/sbproxy/scripts"
TMP="$(mktemp -d /tmp/sbproxy-dns-strategy.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT INT TERM

mkdir -p "$TMP/uci" /etc/sbproxy/resources
created_direct=''
created_proxy=''
created_geosite=''
created_geoip=''
cleanup_resources() {
	[ -z "$created_direct" ] || rm -f /etc/sbproxy/resources/direct_list.txt
	[ -z "$created_proxy" ] || rm -f /etc/sbproxy/resources/proxy_list.txt
	[ -z "$created_geosite" ] || rm -f /etc/sbproxy/resources/geosite_cn.srs
	[ -z "$created_geoip" ] || rm -f /etc/sbproxy/resources/geoip_cn.srs
	rm -rf "$TMP"
}
trap cleanup_resources EXIT INT TERM

if [ ! -e /etc/sbproxy/resources/geosite_cn.srs ]; then
	cp "$ROOT/root/etc/sbproxy/resources/geosite_cn.srs" /etc/sbproxy/resources/geosite_cn.srs
	created_geosite=1
fi
if [ ! -e /etc/sbproxy/resources/geoip_cn.srs ]; then
	cp "$ROOT/root/etc/sbproxy/resources/geoip_cn.srs" /etc/sbproxy/resources/geoip_cn.srs
	created_geoip=1
fi
if [ ! -e /etc/sbproxy/resources/direct_list.txt ]; then
	printf '%s\n' 'direct-list.example' > /etc/sbproxy/resources/direct_list.txt
	created_direct=1
fi
if [ ! -e /etc/sbproxy/resources/proxy_list.txt ]; then
	printf '%s\n' 'proxy-list.example' > /etc/sbproxy/resources/proxy_list.txt
	created_proxy=1
fi

cp "$ROOT/root/usr/share/sbproxy/defaults/sbproxy" "$TMP/uci/sbproxy"
cfg() { uci -q -c "$TMP/uci" "$@"; }
render() {
	SBPROXY_UCI_CONFIG_DIR="$TMP/uci" SBPROXY_CLIENT_CONFIG_PATH="$TMP/$1.json" \
		ucode -S -L "$SCRIPTS" "$SCRIPTS/generate_client.uc"
}

cfg set sbproxy.infra.clash_api_port=19090
cfg set sbproxy.node_a=node
cfg set sbproxy.node_a.type=socks
cfg set sbproxy.node_a.label='node-a'
cfg set sbproxy.node_a.address=192.0.2.1
cfg set sbproxy.node_a.port=1080
cfg set sbproxy.node_b=node
cfg set sbproxy.node_b.type=socks
cfg set sbproxy.node_b.label='node-b'
cfg set sbproxy.node_b.address=192.0.2.2
cfg set sbproxy.node_b.port=1080

# --- 1. Non-custom: bypass_mainland_china (unset vs 0 backward compat, 1 enabled, ipv6=0) ---
cfg set sbproxy.config.routing_mode=bypass_mainland_china
cfg set sbproxy.config.main_node=node_a
cfg set sbproxy.config.ipv6_support=1
cfg delete sbproxy.config.proxy_dns_ipv4_only || true
cfg set sbproxy.dg_direct=domain_route
cfg set sbproxy.dg_direct.enabled=1
cfg set sbproxy.dg_direct.label='DirectGroup'
cfg set sbproxy.dg_direct.node=_direct
cfg add_list sbproxy.dg_direct.domain_suffix='direct-group.example'
cfg set sbproxy.dg_proxy=domain_route
cfg set sbproxy.dg_proxy.enabled=1
cfg set sbproxy.dg_proxy.label='ProxyGroup'
cfg set sbproxy.dg_proxy.node=node_b
cfg add_list sbproxy.dg_proxy.domain_suffix='proxy-group.example'
cfg set sbproxy.dg_inv=domain_route
cfg set sbproxy.dg_inv.enabled=1
cfg set sbproxy.dg_inv.label='InvProxyGroup'
cfg set sbproxy.dg_inv.node=_main
cfg set sbproxy.dg_inv.invert=1
cfg add_list sbproxy.dg_inv.domain_suffix='inv-group.example'
cfg commit sbproxy

render mainland-unset
cfg set sbproxy.config.proxy_dns_ipv4_only=0
cfg commit sbproxy
render mainland-off
cmp -s "$TMP/mainland-unset.json" "$TMP/mainland-off.json"
ucode "$ROOT/tests/check-dns-strategy-config.uc" mainland-off "$TMP/mainland-off.json"

cfg set sbproxy.config.proxy_dns_ipv4_only=1
cfg commit sbproxy
render mainland-on
ucode "$ROOT/tests/check-dns-strategy-config.uc" mainland-on "$TMP/mainland-on.json"

cfg set sbproxy.config.ipv6_support=0
cfg commit sbproxy
render mainland-ipv4-global
ucode "$ROOT/tests/check-dns-strategy-config.uc" mainland-ipv4-global "$TMP/mainland-ipv4-global.json"

# --- 2. Non-custom: global mode (unset vs 0 backward compat, 1 enabled) ---
cfg set sbproxy.config.routing_mode=global
cfg set sbproxy.config.ipv6_support=1
cfg delete sbproxy.config.proxy_dns_ipv4_only || true
cfg commit sbproxy
render global-unset
cfg set sbproxy.config.proxy_dns_ipv4_only=0
cfg commit sbproxy
render global-off
cmp -s "$TMP/global-unset.json" "$TMP/global-off.json"
ucode "$ROOT/tests/check-dns-strategy-config.uc" global-off "$TMP/global-off.json"

cfg set sbproxy.config.proxy_dns_ipv4_only=1
cfg commit sbproxy
render global-on
ucode "$ROOT/tests/check-dns-strategy-config.uc" global-on "$TMP/global-on.json"

# --- 3. Custom mode: all dns_rule domain_strategy combinations & edge cases ---
cfg set sbproxy.config.routing_mode=custom
cfg set sbproxy.config.main_node=nil
cfg set sbproxy.config.ipv6_support=1
cfg set sbproxy.rn_proxy=routing_node
cfg set sbproxy.rn_proxy.enabled=1
cfg set sbproxy.rn_proxy.label='ProxyOut'
cfg set sbproxy.rn_proxy.node=node_a
cfg set sbproxy.routing.default_outbound=rn_proxy
cfg set sbproxy.proxy_dns=dns_server
cfg set sbproxy.proxy_dns.enabled=1
cfg set sbproxy.proxy_dns.label='ProxyDNS'
cfg set sbproxy.proxy_dns.type=https
cfg set sbproxy.proxy_dns.server=dns.google
cfg set sbproxy.proxy_dns.path='/dns-query'
cfg set sbproxy.proxy_dns.domain_resolver=default-dns
cfg set sbproxy.proxy_dns.domain_strategy=ipv4_only
cfg set sbproxy.proxy_dns.outbound=rn_proxy

# Rule 1: route + ipv4_only
cfg set sbproxy.r_google=dns_rule
cfg set sbproxy.r_google.enabled=1
cfg add_list sbproxy.r_google.domain_suffix='google.example'
cfg set sbproxy.r_google.action=route
cfg set sbproxy.r_google.server=proxy_dns
cfg set sbproxy.r_google.domain_strategy=ipv4_only

# Rule 2: route + ipv6_only
cfg set sbproxy.r_v6=dns_rule
cfg set sbproxy.r_v6.enabled=1
cfg add_list sbproxy.r_v6.domain_suffix='ipv6only.example'
cfg set sbproxy.r_v6.action=route
cfg set sbproxy.r_v6.server=proxy_dns
cfg set sbproxy.r_v6.domain_strategy=ipv6_only

# Rule 3: legacy prefer_ipv4 ignored safely
cfg set sbproxy.r_legacy=dns_rule
cfg set sbproxy.r_legacy.enabled=1
cfg add_list sbproxy.r_legacy.domain_suffix='legacy-prefer.example'
cfg set sbproxy.r_legacy.action=route
cfg set sbproxy.r_legacy.server=proxy_dns
cfg set sbproxy.r_legacy.domain_strategy=prefer_ipv4

# Rule 4: invert=1 + ipv4_only
cfg set sbproxy.r_inv=dns_rule
cfg set sbproxy.r_inv.enabled=1
cfg add_list sbproxy.r_inv.domain_suffix='invert.example'
cfg set sbproxy.r_inv.invert=1
cfg set sbproxy.r_inv.action=route
cfg set sbproxy.r_inv.server=proxy_dns
cfg set sbproxy.r_inv.domain_strategy=ipv4_only

# Rule 5: match_response + ipv4_only
cfg set sbproxy.r_resp=dns_rule
cfg set sbproxy.r_resp.enabled=1
cfg add_list sbproxy.r_resp.domain_suffix='resp.example'
cfg set sbproxy.r_resp.match_response=1
cfg set sbproxy.r_resp.evaluate_server=proxy_dns
cfg add_list sbproxy.r_resp.ip_cidr='8.8.8.0/24'
cfg set sbproxy.r_resp.action=route
cfg set sbproxy.r_resp.server=proxy_dns
cfg set sbproxy.r_resp.domain_strategy=ipv4_only

# Rule 6: match_response + invert=1 + ipv4_only
cfg set sbproxy.r_respinv=dns_rule
cfg set sbproxy.r_respinv.enabled=1
cfg add_list sbproxy.r_respinv.domain_suffix='respinv.example'
cfg set sbproxy.r_respinv.match_response=1
cfg set sbproxy.r_respinv.evaluate_server=proxy_dns
cfg add_list sbproxy.r_respinv.ip_cidr='1.1.1.0/24'
cfg set sbproxy.r_respinv.invert=1
cfg set sbproxy.r_respinv.action=route
cfg set sbproxy.r_respinv.server=proxy_dns
cfg set sbproxy.r_respinv.domain_strategy=ipv4_only

# Rule 7: existing query_type [A, AAAA, HTTPS] + ipv4_only
cfg set sbproxy.r_qtsplit=dns_rule
cfg set sbproxy.r_qtsplit.enabled=1
cfg add_list sbproxy.r_qtsplit.domain_suffix='qtsplit.example'
cfg add_list sbproxy.r_qtsplit.query_type='A'
cfg add_list sbproxy.r_qtsplit.query_type='AAAA'
cfg add_list sbproxy.r_qtsplit.query_type='HTTPS'
cfg set sbproxy.r_qtsplit.action=route
cfg set sbproxy.r_qtsplit.server=proxy_dns
cfg set sbproxy.r_qtsplit.domain_strategy=ipv4_only

# Rule 8: existing query_type [28] + ipv4_only
cfg set sbproxy.r_qtall=dns_rule
cfg set sbproxy.r_qtall.enabled=1
cfg add_list sbproxy.r_qtall.domain_suffix='qtall.example'
cfg add_list sbproxy.r_qtall.query_type='28'
cfg set sbproxy.r_qtall.action=route
cfg set sbproxy.r_qtall.server=proxy_dns
cfg set sbproxy.r_qtall.domain_strategy=ipv4_only

# Rule 9: existing query_type [TXT] + ipv4_only (no overlap)
cfg set sbproxy.r_qttxt=dns_rule
cfg set sbproxy.r_qttxt.enabled=1
cfg add_list sbproxy.r_qttxt.domain_suffix='qttxt.example'
cfg add_list sbproxy.r_qttxt.query_type='TXT'
cfg set sbproxy.r_qttxt.action=route
cfg set sbproxy.r_qttxt.server=proxy_dns
cfg set sbproxy.r_qttxt.domain_strategy=ipv4_only

# Rule 10: ip_version=4 + ipv4_only
cfg set sbproxy.r_v4ver=dns_rule
cfg set sbproxy.r_v4ver.enabled=1
cfg add_list sbproxy.r_v4ver.domain_suffix='ipv4ver.example'
cfg set sbproxy.r_v4ver.ip_version=4
cfg set sbproxy.r_v4ver.action=route
cfg set sbproxy.r_v4ver.server=proxy_dns
cfg set sbproxy.r_v4ver.domain_strategy=ipv4_only

# Rule 11: ip_version=6 + ipv4_only
cfg set sbproxy.r_v6ver=dns_rule
cfg set sbproxy.r_v6ver.enabled=1
cfg add_list sbproxy.r_v6ver.domain_suffix='ipv6ver.example'
cfg set sbproxy.r_v6ver.ip_version=6
cfg set sbproxy.r_v6ver.action=route
cfg set sbproxy.r_v6ver.server=proxy_dns
cfg set sbproxy.r_v6ver.domain_strategy=ipv4_only

# Rule 12: action=evaluate + ipv4_only
cfg set sbproxy.r_eval=dns_rule
cfg set sbproxy.r_eval.enabled=1
cfg add_list sbproxy.r_eval.domain_suffix='evalonly.example'
cfg set sbproxy.r_eval.action=evaluate
cfg set sbproxy.r_eval.server=proxy_dns
cfg set sbproxy.r_eval.domain_strategy=ipv4_only

# Rule 13: action=route-options (strategy only, no other options)
cfg set sbproxy.r_roonly=dns_rule
cfg set sbproxy.r_roonly.enabled=1
cfg add_list sbproxy.r_roonly.domain_suffix='roonly.example'
cfg set sbproxy.r_roonly.action=route-options
cfg set sbproxy.r_roonly.domain_strategy=ipv4_only

# Rule 14: action=route-options (with rewrite_ttl)
cfg set sbproxy.r_rottled=dns_rule
cfg set sbproxy.r_rottled.enabled=1
cfg add_list sbproxy.r_rottled.domain_suffix='rottled.example'
cfg set sbproxy.r_rottled.action=route-options
cfg set sbproxy.r_rottled.rewrite_ttl=60
cfg set sbproxy.r_rottled.domain_strategy=ipv4_only

# Rule 15: action=reject with stale domain_strategy
cfg set sbproxy.r_rej=dns_rule
cfg set sbproxy.r_rej.enabled=1
cfg add_list sbproxy.r_rej.domain_suffix='rej.example'
cfg set sbproxy.r_rej.action=reject
cfg set sbproxy.r_rej.domain_strategy=ipv4_only

cfg commit sbproxy
render custom
ucode "$ROOT/tests/check-dns-strategy-config.uc" custom "$TMP/custom.json"

# --- 4. Migration test: proxy_dns_ipv4_only default 0, preserves explicit 1 ---
cfg delete sbproxy.config.proxy_dns_ipv4_only || true
cfg commit sbproxy
SBPROXY_UCI_CONFIG_DIR="$TMP/uci" SBPROXY_MIGRATION_SKIP_CLEANUP=1 \
	ucode -S -L "$SCRIPTS" "$SCRIPTS/migrate_config.uc"
test "$(cfg get sbproxy.config.proxy_dns_ipv4_only)" = '0'

cfg set sbproxy.config.proxy_dns_ipv4_only=1
cfg commit sbproxy
SBPROXY_UCI_CONFIG_DIR="$TMP/uci" SBPROXY_MIGRATION_SKIP_CLEANUP=1 \
	ucode -S -L "$SCRIPTS" "$SCRIPTS/migrate_config.uc"
test "$(cfg get sbproxy.config.proxy_dns_ipv4_only)" = '1'

# --- 5. Optional sing-box check ---
if [ -n "${SING_BOX:-}" ]; then
	for name in mainland-off mainland-on mainland-ipv4-global global-off global-on custom; do
		"$SING_BOX" check -c "$TMP/$name.json"
		echo "sing-box check OK: $name.json"
	done
fi

echo 'Router DNS strategy tests passed'

#!/bin/sh

set -eu

PACKAGE_ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
CLIENT="$PACKAGE_ROOT/htdocs/luci-static/resources/view/sbproxy/client.js"
GENERATOR="$PACKAGE_ROOT/root/etc/sbproxy/scripts/generate_client.uc"
MIGRATE="$PACKAGE_ROOT/root/etc/sbproxy/scripts/migrate_config.uc"
DEFAULTS="$PACKAGE_ROOT/root/usr/share/sbproxy/defaults/sbproxy"
SCORE="$PACKAGE_ROOT/root/etc/sbproxy/scripts/smart_score.uc"
SELECT="$PACKAGE_ROOT/root/etc/sbproxy/scripts/smart_select.uc"
PO_ZH="$PACKAGE_ROOT/po/zh_Hans/sbproxy.po"

grep -Fq "proxy_dns_ipv4_only" "$GENERATOR"
grep -Fq "split_dns_rule_strategy" "$GENERATOR"
grep -Fq "query_type: ['AAAA', 'HTTPS']" "$GENERATOR"
grep -Fq "option proxy_dns_ipv4_only '0'" "$DEFAULTS"
grep -Fq "setDefault('config', 'proxy_dns_ipv4_only', '0');" "$MIGRATE"

grep -Fq "'proxy_dns_ipv4_only'" "$CLIENT"
grep -Fq "'domain_strategy', _('Domain strategy')" "$CLIENT"

grep -Fq "network is unreachable" "$SCORE"
grep -Fq "host is unreachable" "$SCORE"
grep -Fq "no route to host" "$SCORE"
grep -Fq "index(line, 'remote: ')" "$SCORE"
grep -Fq "resolveActiveNode" "$SCORE"
grep -Fq "resolveRemoteAttributionTarget" "$SCORE"
grep -Fq "node_types:" "$GENERATOR"
grep -Fq "external_node_types:" "$GENERATOR"
grep -Fq "consumeSessionLogLine" "$SELECT"
grep -Fq "resolveRemoteAttributionTarget" "$SELECT"
grep -Fq "sbproxy-smart-probe-in" "$SELECT"

node "$PACKAGE_ROOT/tests/test-proxy-mode-ui.mjs"
node "$PACKAGE_ROOT/tests/test-dns-strategy-ui.mjs"

if command -v msgfmt >/dev/null 2>&1; then
	msgfmt --check -o /dev/null "$PO_ZH"
fi

echo 'Static DNS IPv4-only strategy and smart unreachable checks passed'

#!/bin/sh

set -eu

PACKAGE_ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
SBPROXY="$PACKAGE_ROOT/htdocs/luci-static/resources/sbproxy.js"
CLIENT="$PACKAGE_ROOT/htdocs/luci-static/resources/view/sbproxy/client.js"
SETTINGS="$PACKAGE_ROOT/htdocs/luci-static/resources/sbproxy/settings.js"

grep -Fq 'CBIEmptySafeMultiValue: form.MultiValue.extend({' "$SBPROXY"
grep -Fq 'return form.MultiValue.prototype.transformChoices.apply(this, arguments) || {};' "$SBPROXY"
test "$(grep -Fc "sb.CBIEmptySafeMultiValue, 'main_urltest_subscriptions'" "$CLIENT")" -eq 1
test "$(grep -Fc "sb.CBIEmptySafeMultiValue, 'urltest_subscriptions'" "$CLIENT")" -eq 1

grep -Fq "showStatus(map.root?.querySelector('.sbp-settings-status'))" "$SETTINGS"
grep -Fq 'if (!checked || !summary)' "$SETTINGS"

echo 'LuCI empty choices test passed: URLTest subscription controls and detached status polling are null-safe'

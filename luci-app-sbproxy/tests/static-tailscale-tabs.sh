#!/bin/sh

set -eu

PACKAGE_ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
CLIENT="$PACKAGE_ROOT/htdocs/luci-static/resources/view/sbproxy/client.js"
TAILSCALE="$PACKAGE_ROOT/htdocs/luci-static/resources/view/sbproxy/tailscale.js"

tailscale_form="$(cat "$TAILSCALE")"

printf '%s\n' "$tailscale_form" | grep -Fq 's.hidetitle = true;'
if grep -Fq "s.tab('tailscale'" "$CLIENT"; then
	echo 'Client settings must not contain a nested Tailscale tab' >&2
	exit 1
fi

for group in general routing dns security relay derp authentication advanced; do
	test "$(printf '%s\n' "$tailscale_form" | grep -Fc "s.tab('$group'")" -eq 1
done

for field in enabled hostname; do
	printf '%s\n' "$tailscale_form" | grep -Eq "s\.taboption\('general', [^,]+, '$field'"
done

printf '%s\n' "$tailscale_form" | grep -Fq 'createGroup('
printf '%s\n' "$tailscale_form" | grep -Fq "E('summary'"
printf '%s\n' "$tailscale_form" | grep -Fq "s.tabs = null;"
printf '%s\n' "$tailscale_form" | grep -Fq "https://login.tailscale.com/admin/machines"
printf '%s\n' "$tailscale_form" | grep -Fq 'status.auth_url'
printf '%s\n' "$tailscale_form" | grep -Fq 'if (canWrite)'
printf '%s\n' "$tailscale_form" | grep -Fq 'function showTailscalePeerDetails(peer, opener, canWrite)'
printf '%s\n' "$tailscale_form" | grep -Fq "interfaceStatus.up ? _('Available')"

for section in 'Node Overview' 'Health Status' 'Interface' 'Route Status' 'Peers'; do
	printf '%s\n' "$tailscale_form" | grep -Fq "_('$section')"
done

for field in accept_routes subnet_routes advertise_routes advertise_exit_node disable_snat_subnet_routes exit_node exit_node_allow_lan_access access; do
	printf '%s\n' "$tailscale_form" | grep -Eq "s\.taboption\('routing', [^,]+, '$field'"
done
printf '%s\n' "$tailscale_form" | grep -Fq "s.taboption('routing', form.ListValue, 'exit_node'"
printf '%s\n' "$tailscale_form" | grep -Fq "exit_node: /.+/"
printf '%s\n' "$tailscale_form" | grep -Fq "tailscaleStatus.peer_routes"
printf '%s\n' "$tailscale_form" | grep -Fq "localAdvertiseSubnets"
printf '%s\n' "$tailscale_form" | grep -Fq "configuredPeerRoutes"
printf '%s\n' "$tailscale_form" | grep -Fq "configuredAdvertiseRoutes"
printf '%s\n' "$tailscale_form" | grep -Fq "subnetRouteOption.value(route.route, route.route)"
printf '%s\n' "$tailscale_form" | grep -Fq "advertiseRouteOption.value(route.value, route.value)"
printf '%s\n' "$tailscale_form" | grep -Fq "subnetRouteOption.value('-', _('Enter a custom CIDR'))"
printf '%s\n' "$tailscale_form" | grep -Fq "advertiseRouteOption.value('-', _('Enter a custom CIDR'))"
printf '%s\n' "$tailscale_form" | grep -Fq "widget.addChoices(values, labels)"
printf '%s\n' "$tailscale_form" | grep -Fq "function addExitNodeChoices(status)"
printf '%s\n' "$tailscale_form" | grep -Fq "function refreshTailscaleStatus()"
printf '%s\n' "$tailscale_form" | grep -Fq "resolveTailscaleStatus(4000, null)"
printf '%s\n' "$tailscale_form" | grep -Fq "poll.add(refreshTailscaleStatus, 5)"
printf '%s\n' "$tailscale_form" | grep -Fq 'retain every real UCI option in this section.'
printf '%s\n' "$tailscale_form" | grep -Fq 'option.retain = true;'
printf '%s\n' "$tailscale_form" | grep -Fq "document.addEventListener('visibilitychange', refreshOnFocus)"
printf '%s\n' "$tailscale_form" | grep -Fq "window.addEventListener('focus', refreshOnFocus)"
printf '%s\n' "$tailscale_form" | grep -Fq "window.addEventListener('pageshow', refreshOnFocus)"
printf '%s\n' "$tailscale_form" | grep -Fq "o.depends({ enabled: '1', advertise_exit_node: '0' });"
if printf '%s\n' "$tailscale_form" | grep -Fq "this.section.formvalue(sectionId, 'advertise_exit_node')"; then
	echo 'Embedded Tailscale flags must not use cross-validation through a nested SectionValue' >&2
	exit 1
fi

for field in magic_dns accept_search_domain; do
	printf '%s\n' "$tailscale_form" | grep -Eq "s\.taboption\('dns', [^,]+, '$field'"
done

for field in ssh_server ssh_disable_pty ssh_disable_sftp ssh_disable_forwarding taildrop_enabled taildrop_directory; do
	printf '%s\n' "$tailscale_form" | grep -Eq "s\.taboption\('security', [^,]+, '$field'"
done

for field in relay_server_enabled relay_server_port relay_server_firewall relay_server_static_endpoints; do
	printf '%s\n' "$tailscale_form" | grep -Eq "s\.taboption\('relay', [^,]+, '$field'"
done

for field in derp_server_enabled derp_listen derp_port derp_firewall derp_tls_mode derp_stun_enabled derp_stun_port; do
	printf '%s\n' "$tailscale_form" | grep -Eq "s\.taboption\('derp', [^,]+, '$field'"
done

for field in control_url auth_key auth_key_file ephemeral advertise_tags; do
	printf '%s\n' "$tailscale_form" | grep -Eq "s\.taboption\('authentication', [^,]+, '$field'"
done
for field in _ping_target _ping state_directory system_interface_name system_interface_mtu listen_port bind_interface udp_timeout; do
	printf '%s\n' "$tailscale_form" | grep -Eq "s\.taboption\('advanced', [^,]+, '$field'"
done

echo 'Tailscale UI checks passed: status, disclosures, retained options and polling are present'

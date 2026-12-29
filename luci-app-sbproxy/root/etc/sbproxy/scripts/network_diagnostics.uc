// SPDX-License-Identifier: GPL-2.0-only

import { lstat, readfile } from 'fs';
import { assessCoreHealth, inspectCoreProcess, requiredPorts } from './core_health.uc';
import { isEmpty, RUN_DIR } from './sbproxy.uc';

function check(id, state, reason) {
	return { id, state, reason };
}

function checkWAN(ubus) {
	const wan = ubus?.call('network.interface', 'status', { interface: 'wan' });
	const wan6 = ubus?.call('network.interface', 'status', { interface: 'wan6' });
	if (wan?.up === true || wan6?.up === true)
		return check('wan', 'pass', 'wan_up');
	if (wan?.up === false || wan6?.up === false)
		return check('wan', 'fail', 'wan_down');
	return check('wan', 'unknown', 'wan_unavailable');
}

function checkDefaultRoute(command) {
	const ipv4 = command('ip -4 route show table main default', 4096);
	const ipv6 = command('ip -6 route show table main default', 4096);
	if ((!ipv4.code && match(ipv4.output, /(^|\n)default\s/)) ||
	    (!ipv6.code && match(ipv6.output, /(^|\n)default\s/)))
		return check('default_route', 'pass', 'default_route_present');
	if (ipv4.code || ipv6.code)
		return check('default_route', 'unknown', 'route_unavailable');
	return check('default_route', 'fail', 'default_route_missing');
}

function readRuntimeConfig(path) {
	const limit = 256 * 1024;
	const text = readfile(path, limit + 1);
	if (!text || length(text) > limit)
		return null;
	try { return json(text); } catch (e) { return null; }
}

function checkCore(id, expected, instances, name, ports) {
	if (!expected) return check(id, 'skip', 'role_disabled');
	if (!instances) return check(id, 'unknown', 'service_unavailable');
	if (!instances[name]?.running || int(instances[name].pid) <= 0)
		return check(id, 'fail', 'core_stopped');
	const path = `${RUN_DIR}/${name}.json`;
	const runtime = readRuntimeConfig(path);
	if (type(runtime) !== 'object')
		return check(id, 'unknown', 'runtime_config_unavailable');
	const listeners = requiredPorts(runtime);
	for (let port in ports)
		if (index(listeners, port) < 0) push(listeners, port);
	const result = assessCoreHealth({ instances: [{ name, config: path, ports: listeners }] }, instances, inspectCoreProcess);
	if (result.ok) return check(id, 'pass', 'core_listening');
	return check(id, 'fail', match(result.error, /has not opened/) ? 'missing_listener' : 'core_mismatch');
}

function checkDNSMasq(config, dns_port) {
	if (!dns_port) return check('dnsmasq', 'fail', 'invalid_local_port');
	let id;
	config.foreach('dhcp', 'dnsmasq', (section) => {
		id = section['.name'];
		return false;
	});
	if (!id || !match(id, /^[a-zA-Z0-9_]+$/))
		return check('dnsmasq', 'unknown', 'dnsmasq_unavailable');
	const dns_config = readfile(`/tmp/etc/dnsmasq.conf.${id}`, 32768);
	if (!dns_config)
		return check('dnsmasq', 'unknown', 'dnsmasq_unavailable');
	// Match the first dnsmasq instance and directory used by the service startup.
	const dir_setting = match(dns_config, /(^|\n)conf-dir=([^\r\n,]+)/)?.[2] ||
		split(config.get('dhcp', id, 'confdir') || '', ',')[0];
	const dir = match(dir_setting || '', /^\//) ? replace(dir_setting, /\/$/, '') : `/tmp/dnsmasq.${id}.d`;
	const redirect_dir = dir + '/dnsmasq-sbproxy.d';
	const include = readfile(dir + '/dnsmasq-sbproxy.conf', 2048);
	const redirect = readfile(redirect_dir + '/redirect-dns.conf', 2048);
	const lines = split(redirect || '', '\n');
	if (index(split(include || '', '\n'), `conf-dir=${redirect_dir}`) >= 0 &&
	    index(lines, 'no-resolv') >= 0 && index(lines, `server=127.0.0.1#${dns_port}`) >= 0)
		return check('dnsmasq', 'pass', 'dnsmasq_redirect_present');
	return check('dnsmasq', 'fail', 'dnsmasq_redirect_missing');
}

function checkLocalDNS(command) {
	const result = command('nslookup -timeout=2 -retry=1 example.com 127.0.0.1', 1024);
	if (result.code === 127 || match(result.output, /usage:/i))
		return check('local_dns', 'unknown', 'dns_probe_unavailable');
	if (!result.code && match(result.output, /\nName:\s+[^\n]+\nAddress(\s+\d+)?:\s+[0-9a-fA-F:.]+(\s|$)/))
		return check('local_dns', 'pass', 'dns_resolved');
	return check('local_dns', 'fail', 'dns_lookup_failed');
}

function checkTUN(command, name) {
	if (!match(name, /^[a-zA-Z0-9_.:-]{1,15}$/))
		return check('tun', 'fail', 'invalid_tun_name');
	if (!lstat('/sys/class/net/' + name))
		return check('tun', 'fail', 'tun_missing');
	const table = command('nft list tables', 4096);
	if (table.code)
		return check('tun', 'unknown', 'nft_unavailable');
	if (!match(table.output, /(^|\n)table inet sing-box(\n|$)/))
		return check('tun', 'fail', 'tun_rules_missing');
	const rules = command('nft -t list table inet sing-box', 16384);
	if (rules.code)
		return check('tun', 'unknown', 'nft_unavailable');
	if (!match(rules.output, /hook prerouting\s/))
		return check('tun', 'fail', 'tun_rules_missing');
	return check('tun', 'pass', 'tun_rules_present');
}

export function diagnoseNetwork(config, ubus, command, proxy_probe, mixed_port) {
	const mode = config.get('sbproxy', 'config', 'routing_mode') || 'bypass_mainland_china';
	const outbound = mode === 'custom' ? config.get('sbproxy', 'routing', 'default_outbound') :
		config.get('sbproxy', 'config', 'main_node');
	const proxy = mode !== 'disabled' && !isEmpty(outbound);
	const tailscale = config.get('sbproxy', 'tailscale', 'enabled') === '1';
	const server = config.get('sbproxy', 'server', 'enabled') === '1';
	const service = ubus?.call('service', 'list', { name: 'sbproxy' });
	const instances = type(service) === 'object' ? (service.sbproxy?.instances || {}) : null;
	const configured_dns = int(config.get('sbproxy', 'infra', 'dns_port') || 5333);
	const dns_port = configured_dns > 0 && configured_dns <= 65535 ? configured_dns : null;
	const client_ports = [];
	if (proxy && mixed_port) push(client_ports, `tcp:${mixed_port}`);
	if ((proxy || (tailscale && config.get('sbproxy', 'tailscale', 'magic_dns') !== '0')) && dns_port)
		push(client_ports, `tcp:${dns_port}`, `udp:${dns_port}`);

	const checks = [checkWAN(ubus), checkDefaultRoute(command),
		checkCore('client_core', proxy || tailscale, instances, 'sing-box-c', client_ports),
		checkCore('server_core', server, instances, 'sing-box-s', [])];
	if (!proxy) {
		for (let id in ['dnsmasq', 'local_dns', 'tun', 'proxy'])
			push(checks, check(id, 'skip', 'proxy_disabled'));
		return { checks };
	}

	push(checks, checkDNSMasq(config, dns_port), checkLocalDNS(command),
		checkTUN(command, config.get('sbproxy', 'infra', 'tun_name') || 'singtun0'));
	if (!mixed_port) {
		push(checks, check('proxy', 'fail', 'invalid_local_port'));
	} else if (checks[2].state !== 'pass') {
		push(checks, check('proxy', 'skip', 'core_not_ready'));
	} else {
		const result = proxy_probe(mixed_port);
		let row = check('proxy', 'unknown', 'proxy_probe_unavailable');
		if (result?.transport_connected === true)
			row = check('proxy', 'pass', result.http_code ? 'proxy_http_response' : 'proxy_transport_only');
		else if (result?.transport_connected === false)
			row = check('proxy', 'fail', result.timed_out ? 'proxy_timeout' : 'proxy_connection_failed');
		row.http_code = result?.http_code;
		push(checks, row);
	}
	return { checks };
}

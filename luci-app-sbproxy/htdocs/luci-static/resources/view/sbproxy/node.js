/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2022-2025 ImmortalWrt.org
 */

'use strict';
'require dom';
'require form';
'require session';
'require fs';
'require rpc';
'require uci';
'require ui';
'require view';

'require sbproxy as sb';
'require sbproxy-ui as sbpUI';
'require tools.widgets as widgets';

const callNodeLatencyTest = rpc.declare({
	object: 'luci.sbproxy',
	method: 'node_latency_test',
	params: ['nodes', 'batched'],
	expect: { '': { results: [] } },
	reject: true
});

const callProbeSettings = rpc.declare({
	object: 'luci.sbproxy',
	method: 'probe_settings',
	expect: { '': {} }
});

async function runNodeLatencyBatches(sectionIds, batchSize, probe, update, resize = () => {}, start = () => {}) {
	let offset = 0;
	while (offset < sectionIds.length) {
		const batch = sectionIds.slice(offset, offset + batchSize);
		start(batch);
		let response;
		try {
			response = await probe(batch);
		} catch (e) {
			for (const id of sectionIds.slice(offset))
				update(id, null, 'rpc_failed');
			return;
		}
		if (response?.error === 'batch_too_large' &&
		    Number.isInteger(response.node_batch_size) && response.node_batch_size > 0 &&
		    response.node_batch_size < batch.length) {
			batchSize = response.node_batch_size;
			resize(batchSize, batch);
			continue;
		}
		if (response?.error) {
			for (const id of sectionIds.slice(offset))
				update(id, null, response.error);
			return;
		}
		const results = new Map();
		for (const result of (Array.isArray(response?.results) ? response.results : []))
			if (result?.node) results.set(result.node, result);
		for (const id of batch)
			update(id, results.get(id), 'invalid_response');
		offset += batch.length;
	}
}

function allowInsecureConfirm(ev, _section_id, value) {
	if (value === '1' && !confirm(_('Are you sure to allow insecure?')))
		ev.target.firstElementChild.checked = null;
}

function normalizeHysteriaHoppingPort(mport) {
	if (!mport)
		return null;

	const ports = mport.split(',')
		.map((p) => p.trim())
		.filter((p) => p.length)
		.map((p) => (/^\d+$/.test(p) ? `${p}:${p}` : p.replace('-', ':')));
	return ports.length ? ports : null;
}

function validateCronField(field, minimum, maximum) {
	return field.split(',').every((item) => {
		const parts = item.split('/');
		if (parts.length > 2 || !parts[0])
			return false;

		if (parts.length === 2) {
			const step = Number(parts[1]);
			if (!/^\d+$/.test(parts[1]) || step < 1 || step > maximum - minimum + 1)
				return false;
		}

		if (parts[0] === '*')
			return true;

		const range = parts[0].split('-');
		if (range.length > 2 || range.some((value) => !/^\d+$/.test(value)))
			return false;

		const start = Number(range[0]);
		const end = Number(range[range.length - 1]);
		return start >= minimum && end <= maximum && start <= end;
	});
}

function validateCronExpression(_section_id, value) {
	const fields = String(value || '').trim().replace(/\s+/g, ' ').split(' ');
	const limits = [ [ 0, 59 ], [ 0, 23 ], [ 1, 31 ], [ 1, 12 ], [ 0, 6 ] ];

	if (fields.length === limits.length && fields.every((field, index) =>
		validateCronField(field, limits[index][0], limits[index][1])))
		return true;

	return _('Minutes (0-59), hours (0-23), days (1-31), months (1-12), weekdays (0-6).');
}

function parseShareLink(uri, features) {
	let config, url, params;

	uri = uri.split('://');
	if (uri[0] && uri[1]) {
		switch (uri[0]) {
		case 'anytls':
			/* https://github.com/anytls/anytls-go/blob/v0.0.8/docs/uri_scheme.md */
			url = new URL('http://' + uri[1]);
			params = url.searchParams;
			let anytls_fp = params.get('fp');
			if (['none', 'disable', 'disabled'].includes(anytls_fp))
				anytls_fp = null;
			else if (!anytls_fp)
				anytls_fp = 'chrome';

			/* Check if password exists */
			if (!url.username)
				return null;

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'anytls',
				address: url.hostname,
				port: url.port || '80',
				password: url.username ? decodeURIComponent(url.username) : null,
				tls: '1',
				tls_sni: params.get('sni'),
				tls_insecure: (params.get('insecure') === '1' || params.get('allowInsecure') === '1') ? '1' : '0',
				tls_utls: features.with_utls ? anytls_fp : null
			};

			break;
		case 'http':
		case 'https':
			url = new URL('http://' + uri[1]);

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'http',
				address: url.hostname,
				port: url.port || '80',
				username: url.username ? decodeURIComponent(url.username) : null,
				password: url.password ? decodeURIComponent(url.password) : null,
				tls: (uri[0] === 'https') ? '1' : '0'
			};

			break;
		case 'hysteria':
			/* https://github.com/HyNetwork/hysteria/wiki/URI-Scheme */
			url = new URL('http://' + uri[1]);
			params = url.searchParams;

			/* WeChat-Video / FakeTCP are unsupported by sing-box currently */
			if (!features.with_quic || (params.get('protocol') && params.get('protocol') !== 'udp'))
				return null;

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'hysteria',
				address: url.hostname,
				port: url.port || '80',
				hysteria_hopping_port: normalizeHysteriaHoppingPort(params.get('mport')),
				hysteria_auth_type: params.get('auth') ? 'string' : null,
				hysteria_auth_payload: params.get('auth'),
				hysteria_obfs_password: params.get('obfsParam'),
				hysteria_down_mbps: params.get('downmbps'),
				hysteria_up_mbps: params.get('upmbps'),
				tls: '1',
				tls_insecure: (params.get('insecure') === '1' || params.get('allowInsecure') === '1') ? '1' : '0',
				tls_sni: params.get('peer'),
				tls_alpn: params.get('alpn')
			};

			break;
		case 'hysteria2':
		case 'hy2':
			/* https://v2.hysteria.network/docs/developers/URI-Scheme/ */
			url = new URL('http://' + uri[1]);
			params = url.searchParams;

			if (!features.with_quic)
				return null;

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'hysteria2',
				address: url.hostname,
				port: url.port || '80',
				password: url.username ? (
					decodeURIComponent(url.username + (url.password ? (':' + url.password) : ''))
				) : null,
				hysteria_hopping_port: normalizeHysteriaHoppingPort(params.get('mport')),
				hysteria_obfs_type: params.get('obfs'),
				hysteria_obfs_password: params.get('obfs-password'),
				tls: '1',
				tls_insecure: (params.get('insecure') === '1' || params.get('allowInsecure') === '1') ? '1' : '0',
				tls_sni: params.get('sni')
			};

			break;
		case 'socks':
		case 'socks4':
		case 'socks4a':
		case 'socks5':
		case 'socks5h':
			url = new URL('http://' + uri[1]);

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'socks',
				address: url.hostname,
				port: url.port || '80',
				username: url.username ? decodeURIComponent(url.username) : null,
				password: url.password ? decodeURIComponent(url.password) : null,
				socks_version: (uri[0].includes('4')) ? '4' : '5'
			};

			break;
		case 'ss':
			try {
				/* "Lovely" Shadowrocket format */
				try {
					let suri = uri[1].split('#'), slabel = '';
					if (suri.length <= 2) {
						if (suri.length === 2)
							slabel = '#' + suri[1];
						uri[1] = sb.decodeBase64Str(suri[0]) + slabel;
					}
				} catch(e) { }

				/* SIP002 format https://shadowsocks.org/guide/sip002.html */
				url = new URL('http://' + uri[1]);

				let userinfo;
				if (url.username && url.password) {
					/* User info encoded with URIComponent */
					userinfo = [url.username, decodeURIComponent(url.password)];
				} else if (url.username) {
					/* User info encoded with base64 */
					userinfo = sb.decodeBase64Str(decodeURIComponent(url.username)).split(':');
					if (userinfo.length > 1)
						userinfo = [userinfo[0], userinfo.slice(1).join(':')]
				}

				if (!sb.shadowsocks_encrypt_methods.includes(userinfo[0]))
					return null;

				let plugin, plugin_opts;
				if (url.search && url.searchParams.get('plugin')) {
					let plugin_info = url.searchParams.get('plugin').split(';');
					plugin = plugin_info[0];
					plugin_opts = (plugin_info.length > 1) ? plugin_info.slice(1).join(';') : null;
				}

				config = {
					label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
					type: 'shadowsocks',
					address: url.hostname,
					port: url.port || '80',
					shadowsocks_encrypt_method: userinfo[0],
					password: userinfo[1],
					shadowsocks_plugin: plugin,
					shadowsocks_plugin_opts: plugin_opts
				};
			} catch(e) {
				/* Legacy format https://github.com/shadowsocks/shadowsocks-org/commit/78ca46cd6859a4e9475953ed34a2d301454f579e */
				uri = uri[1].split('@');
				if (uri.length < 2)
					return null;
				else if (uri.length > 2)
					uri = [ uri.slice(0, -1).join('@'), uri.slice(-1).toString() ];

				config = {
					type: 'shadowsocks',
					address: uri[1].split(':')[0],
					port: uri[1].split(':')[1],
					shadowsocks_encrypt_method: uri[0].split(':')[0],
					password: uri[0].split(':').slice(1).join(':')
				};
			}

			break;
		case 'trojan':
			/* https://p4gefau1t.github.io/trojan-go/developer/url/ */
			url = new URL('http://' + uri[1]);
			params = url.searchParams;

			/* Check if password exists */
			if (!url.username)
				return null;

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'trojan',
				address: url.hostname,
				port: url.port || '80',
				password: decodeURIComponent(url.username),
				transport: params.get('type') !== 'tcp' ? params.get('type') : null,
				tls: '1',
				tls_insecure: (params.get('insecure') === '1' || params.get('allowInsecure') === '1') ? '1' : '0',
				tls_sni: params.get('sni')
			};
			switch (params.get('type')) {
			case 'grpc':
				config.grpc_servicename = params.get('serviceName');
				break;
			case 'ws':
				config.ws_host = params.get('host') ? decodeURIComponent(params.get('host')) : null;
				config.ws_path = params.get('path') ? decodeURIComponent(params.get('path')) : null;
				if (config.ws_path && config.ws_path.includes('?ed=')) {
					config.websocket_early_data_header = 'Sec-WebSocket-Protocol';
					config.websocket_early_data = config.ws_path.split('?ed=')[1];
					config.ws_path = config.ws_path.split('?ed=')[0];
				}
				break;
			}

			break;
		case 'tuic':
			/* https://github.com/daeuniverse/dae/discussions/182 */
			url = new URL('http://' + uri[1]);
			params = url.searchParams;

			/* Check if uuid exists */
			if (!url.username)
				return null;

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'tuic',
				address: url.hostname,
				port: url.port || '80',
				uuid: url.username,
				password: url.password ? decodeURIComponent(url.password) : null,
				tuic_congestion_control: params.get('congestion_control'),
				tuic_udp_relay_mode: params.get('udp_relay_mode'),
				tls: '1',
				tls_insecure: (params.get('insecure') === '1' || params.get('allowInsecure') === '1') ? '1' : '0',
				tls_sni: params.get('sni'),
				tls_alpn: params.get('alpn') ? decodeURIComponent(params.get('alpn')).split(',') : null
			};

			break;
		case 'vless':
			/* https://github.com/XTLS/Xray-core/discussions/716 */
			url = new URL('http://' + uri[1]);
			params = url.searchParams;

			/* Unsupported protocol */
			if (params.get('type') === 'kcp')
				return null;
			else if (params.get('type') === 'quic' && ((params.get('quicSecurity') && params.get('quicSecurity') !== 'none') || !features.with_quic))
				return null;
			/* Check if uuid and type exist */
			if (!url.username || !params.get('type'))
				return null;

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'vless',
				address: url.hostname,
				port: url.port || '80',
				uuid: url.username,
				transport: params.get('type') !== 'tcp' ? params.get('type') : null,
				tls: ['tls', 'xtls', 'reality'].includes(params.get('security')) ? '1' : '0',
				tls_insecure: (params.get('insecure') === '1' || params.get('allowInsecure') === '1') ? '1' : '0',
				tls_sni: params.get('sni'),
				tls_alpn: params.get('alpn') ? decodeURIComponent(params.get('alpn')).split(',') : null,
				tls_reality: (params.get('security') === 'reality') ? '1' : '0',
				tls_reality_public_key: params.get('pbk') ? decodeURIComponent(params.get('pbk')) : null,
				tls_reality_short_id: params.get('sid'),
				tls_utls: features.with_utls ? params.get('fp') : null,
				vless_flow: ['tls', 'reality'].includes(params.get('security')) ? params.get('flow') : null
			};
			switch (params.get('type')) {
			case 'grpc':
				config.grpc_servicename = params.get('serviceName');
				break;
			case 'http':
			case 'tcp':
				if (config.transport === 'http' || params.get('headerType') === 'http') {
					config.http_host = params.get('host') ? decodeURIComponent(params.get('host')).split(',') : null;
					config.http_path = params.get('path') ? decodeURIComponent(params.get('path')) : null;
				}
				break;
			case 'httpupgrade':
				config.httpupgrade_host = params.get('host') ? decodeURIComponent(params.get('host')) : null;
				config.http_path = params.get('path') ? decodeURIComponent(params.get('path')) : null;
				break;
			case 'ws':
				config.ws_host = params.get('host') ? decodeURIComponent(params.get('host')) : null;
				config.ws_path = params.get('path') ? decodeURIComponent(params.get('path')) : null;
				if (config.ws_path && config.ws_path.includes('?ed=')) {
					config.websocket_early_data_header = 'Sec-WebSocket-Protocol';
					config.websocket_early_data = config.ws_path.split('?ed=')[1];
					config.ws_path = config.ws_path.split('?ed=')[0];
				}
				break;
			}

			break;
		case 'vmess':
			/* "Lovely" shadowrocket format */
			if (uri.includes('&'))
				return null;

			/* https://github.com/2dust/v2rayN/wiki/Description-of-VMess-share-link */
			uri = JSON.parse(sb.decodeBase64Str(uri[1]));

			if (uri.v != '2')
				return null;
			/* Unsupported protocols */
			else if (uri.net === 'kcp')
				return null;
			else if (uri.net === 'quic' && ((uri.type && uri.type !== 'none') || !features.with_quic))
				return null;
			/* https://www.v2fly.org/config/protocols/vmess.html#vmess-md5-%E8%AE%A4%E8%AF%81%E4%BF%A1%E6%81%AF-%E6%B7%98%E6%B1%B0%E6%9C%BA%E5%88%B6
			 * else if (uri.aid && parseInt(uri.aid) !== 0)
			 * 	return null;
			 */

			config = {
				label: uri.ps,
				type: 'vmess',
				address: uri.add,
				port: uri.port,
				uuid: uri.id,
				vmess_alterid: uri.aid,
				vmess_encrypt: uri.scy || 'auto',
				transport: (uri.net !== 'tcp') ? uri.net : null,
				tls: uri.tls === 'tls' ? '1' : '0',
				tls_sni: uri.sni || uri.host,
				tls_alpn: uri.alpn ? uri.alpn.split(',') : null,
				tls_utls: features.with_utls ? uri.fp : null
			};
			switch (uri.net) {
			case 'grpc':
				config.grpc_servicename = uri.path;
				break;
			case 'h2':
			case 'tcp':
				if (uri.net === 'h2' || uri.type === 'http') {
					config.transport = 'http';
					config.http_host = uri.host ? uri.host.split(',') : null;
					config.http_path = uri.path;
				}
				break;
			case 'httpupgrade':
				config.httpupgrade_host = uri.host;
				config.http_path = uri.path;
				break;
			case 'ws':
				config.ws_host = uri.host;
				config.ws_path = uri.path;
				if (config.ws_path && config.ws_path.includes('?ed=')) {
					config.websocket_early_data_header = 'Sec-WebSocket-Protocol';
					config.websocket_early_data = config.ws_path.split('?ed=')[1];
					config.ws_path = config.ws_path.split('?ed=')[0];
				}
				break;
			}

			break;
		}
	}

	if (config) {
		if (!config.address || !config.port)
			return null;
		else if (!config.label)
			config.label = config.address + ':' + config.port;

		config.address = config.address.replace(/\[|\]/g, '');
	}

	return config;
}

const NODE_LATENCY_ROW_STATES = Object.freeze({
	UNTESTED: 'untested',
	QUEUED: 'queued',
	TESTING: 'testing',
	SUCCESS: 'success',
	TIMEOUT: 'timeout',
	ERROR: 'error'
});

const NODE_LATENCY_RESULT_STATES = [
	NODE_LATENCY_ROW_STATES.UNTESTED,
	NODE_LATENCY_ROW_STATES.SUCCESS,
	NODE_LATENCY_ROW_STATES.TIMEOUT,
	NODE_LATENCY_ROW_STATES.ERROR
];

function resolveNodeLatencyResult(result) {
	let state = result?.state;
	let latency_ms = (result?.latency_ms != null) ? result.latency_ms : null;
	let error = result?.error || null;

	if (error?.code?.endsWith('_timeout'))
		state = NODE_LATENCY_ROW_STATES.TIMEOUT;
	else if (error)
		state = NODE_LATENCY_ROW_STATES.ERROR;
	else if (latency_ms != null)
		state = NODE_LATENCY_ROW_STATES.SUCCESS;

	return { state, latency_ms, error };
}

function getNodeLatencyErrorText(error_code) {
	switch (error_code) {
	case 'probe_busy':
		return _('Another network test is running. Try again when it finishes.');
	case 'probe_failed':
	case 'backend_execution_failed':
	case 'runtime_launch_failed':
	case 'runtime_prepare_failed':
		return _('Backend execution failed');
	case 'delay_failed':
		return _('Probe failed');
	case 'invalid_outbound':
	case 'invalid_node':
	case 'invalid_routing_context':
		return _('Invalid node');
	case 'invalid_response':
		return _('Invalid response');
	case 'rpc_failed':
		return _('RPC failed');
	default:
		return _('Error');
	}
}

function getNodeLatencyStatusText(row_state) {
	if (!row_state)
		return _('Not tested');

	switch (row_state.state) {
	case NODE_LATENCY_ROW_STATES.QUEUED:
		return _('Waiting to test');
	case NODE_LATENCY_ROW_STATES.TESTING:
		return _('Testing');
	case NODE_LATENCY_ROW_STATES.SUCCESS:
		return (row_state.latency_ms != null) ? _('%s ms').format(row_state.latency_ms) : _('Success');
	case NODE_LATENCY_ROW_STATES.TIMEOUT:
		return _('Timeout');
	case NODE_LATENCY_ROW_STATES.ERROR:
		return getNodeLatencyErrorText(row_state.error?.code);
	case NODE_LATENCY_ROW_STATES.UNTESTED:
	default:
		return _('Not tested');
	}
}

function renderNodeSettings(s, config, features, routing_mode) {
	let o;

	o = s.option(form.Value, 'label', _('Label'));
	o.load = function(section_id) { return this.cfgvalue(section_id) || section_id; };
	o.validate = function(section_id, value) {
		const previous = uci.get(config, section_id, 'label');
		return (value && value === previous) || sb.validateUniqueValue(config, 'node', 'label', section_id, value);
	};
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.ListValue, 'type', _('Type'));
	o.value('direct', _('Direct'));
	o.value('anytls', _('AnyTLS'));
	o.value('http', _('HTTP'));
	if (features.with_quic) {
		o.value('hysteria', _('Hysteria'));
		o.value('hysteria2', _('Hysteria2'));
	}
	o.value('shadowsocks', _('Shadowsocks'));
	o.value('shadowtls', _('ShadowTLS'));
	o.value('socks', _('SOCKS'));
	o.value('ssh', _('SSH'));
	o.value('trojan', _('Trojan'));
	if (features.with_quic)
		o.value('tuic', _('TUIC'));
	if (features.with_wireguard)
		o.value('wireguard', _('WireGuard'));
	o.value('vless', _('VLESS'));
	o.value('vmess', _('VMess'));
	o.rmempty = false;

	o = s.option(form.Value, 'address', _('Address'));
	o.datatype = 'host';
	o.depends({'type': 'direct', '!reverse': true});
	o.rmempty = false;

	o = s.option(form.Value, 'port', _('Port'));
	o.datatype = 'port';
	o.depends({'type': 'direct', '!reverse': true});
	o.rmempty = false;

	o = s.option(widgets.DeviceSelect, 'bind_interface', _('Bind interface'),
		_('Interface used to connect to this node. Leave empty to use automatic detection.'));
	o.multiple = false;
	o.noaliases = true;
	o.modalonly = true;

	o = s.option(form.ListValue, 'domain_resolver', _('Domain resolver'),
		_('DNS server used to resolve this node\'s server address, not the URLTest target.'));
	o.load = function(section_id) {
		delete this.keylist;
		delete this.vallist;
		this.value('', _('Default'));
		this.value('default-dns', _('Default DNS (issued by WAN)'));
		this.value('system-dns', _('System DNS'));
		if (routing_mode === 'custom')
			uci.sections(config, 'dns_server', (res) => {
				if (res.enabled === '1')
					this.value(res['.name'], res.label);
			});
		return this.super('load', section_id);
	};
	o.depends({'type': 'direct', '!reverse': true});
	o.modalonly = true;

	o = s.option(form.ListValue, 'domain_strategy', _('Domain strategy'),
		_('Address family for resolving this node\'s server address.'));
	for (let i in sb.dns_strategy)
		o.value(i, sb.dns_strategy[i]);
	o.depends({'type': 'direct', '!reverse': true});
	o.modalonly = true;

	o = s.option(form.Value, 'username', _('Username'));
	o.depends('type', 'http');
	o.depends('type', 'socks');
	o.depends('type', 'ssh');
	o.modalonly = true;

	o = s.option(form.Value, 'password', _('Password'));
	o.password = true;
	o.depends('type', 'anytls');
	o.depends('type', 'http');
	o.depends('type', 'hysteria2');
	o.depends('type', 'shadowsocks');
	o.depends('type', 'ssh');
	o.depends('type', 'trojan');
	o.depends('type', 'tuic');
	o.depends({'type': 'shadowtls', 'shadowtls_version': '2'});
	o.depends({'type': 'shadowtls', 'shadowtls_version': '3'});
	o.depends({'type': 'socks', 'socks_version': '5'});
	o.validate = function(section_id, value) {
		if (section_id) {
			let type = this.section.formvalue(section_id, 'type');
			let required_type = [ 'anytls', 'shadowsocks', 'shadowtls', 'trojan' ];

			if (required_type.includes(type)) {
				if (type === 'shadowsocks') {
					let encmode = this.section.formvalue(section_id, 'shadowsocks_encrypt_method');
					if (encmode === 'none')
						return true;
				}
				if (!value)
					return _('Expecting: %s').format(_('non-empty value'));
			}
		}

		return true;
	}
	o.modalonly = true;

	/* AnyTLS config start */
	o = s.option(form.Value, 'anytls_idle_session_check_interval', _('Idle session check interval'),
		_('Interval checking for idle sessions, in seconds.'));
	o.datatype = 'uinteger';
	o.placeholder = '30';
	o.depends('type', 'anytls');
	o.modalonly = true;

	o = s.option(form.Value, 'anytls_idle_session_timeout', _('Idle session check timeout'),
		_('In the check, close sessions that have been idle for longer than this, in seconds.'));
	o.datatype = 'uinteger';
	o.placeholder = '30';
	o.depends('type', 'anytls');
	o.modalonly = true;

	o = s.option(form.Value, 'anytls_min_idle_session', _('Minimum idle sessions'),
		_('In the check, at least the first <code>n</code> idle sessions are kept open.'));
	o.datatype = 'uinteger';
	o.placeholder = '0';
	o.depends('type', 'anytls');
	o.modalonly = true;
	/* AnyTLS config end */

	/* Hysteria (2) config start */
	o = s.option(form.DynamicList, 'hysteria_hopping_port', _('Hopping port'));
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.validate = sb.validatePortRange;
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_hop_interval', _('Hop interval'),
		_('Port hopping interval in seconds.'));
	o.datatype = 'uinteger';
	o.placeholder = '30';
	o.depends({'type': 'hysteria', 'hysteria_hopping_port': /[\s\S]/});
	o.depends({'type': 'hysteria2', 'hysteria_hopping_port': /[\s\S]/});
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_hop_interval_max', _('Maximum hop interval'),
		_('Maximum randomized port hopping interval in seconds. Leave empty to use the regular interval.'));
	o.datatype = 'uinteger';
	o.depends({'type': 'hysteria2', 'hysteria_hopping_port': /[\s\S]/});
	o.modalonly = true;

	o = s.option(form.ListValue, 'hysteria_network', _('Network'));
	o.value('', _('TCP and UDP'));
	o.value('udp');
	o.value('tcp');
	o.default = '';
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.modalonly = true;

	o = s.option(form.ListValue, 'hysteria_auth_type', _('Authentication type'));
	o.value('', _('Disable'));
	o.value('base64', _('Base64'));
	o.value('string', _('String'));
	o.depends('type', 'hysteria');
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_auth_payload', _('Authentication payload'));
	o.password = true
	o.depends({'type': 'hysteria', 'hysteria_auth_type': /[\s\S]/});
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.ListValue, 'hysteria_obfs_type', _('Obfuscate type'));
	o.value('', _('Disable'));
	o.value('salamander', _('Salamander'));
	o.value('gecko', _('Gecko'));
	o.depends('type', 'hysteria2');
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_gecko_min_packet_size', _('Gecko minimum packet size'));
	o.datatype = 'range(1,65535)';
	o.depends({'type': 'hysteria2', 'hysteria_obfs_type': 'gecko'});
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_gecko_max_packet_size', _('Gecko maximum packet size'));
	o.datatype = 'range(1,65535)';
	o.depends({'type': 'hysteria2', 'hysteria_obfs_type': 'gecko'});
	o.validate = function(section_id, value) {
		const minimum = Number(this.section.formvalue(section_id, 'hysteria_gecko_min_packet_size'));
		return !section_id || !minimum || Number(value) >= minimum ? true :
			_('The maximum packet size must not be smaller than the minimum packet size.');
	};
	o.modalonly = true;

	o = s.option(form.ListValue, 'hysteria_bbr_profile', _('Hysteria2 BBR profile'));
	o.value('', _('Default'));
	o.value('standard', _('Standard'));
	o.value('conservative', _('Conservative'));
	o.value('aggressive', _('Aggressive'));
	o.depends('type', 'hysteria2');
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_obfs_password', _('Obfuscate password'));
	o.password = true;
	o.depends('type', 'hysteria');
	o.depends({'type': 'hysteria2', 'hysteria_obfs_type': /[\s\S]/});
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_down_mbps', _('Max download speed'),
		_('Max download speed in Mbps.'));
	o.datatype = 'uinteger';
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.validate = function(section_id, value) {
		return !section_id || this.section.formvalue(section_id, 'type') !== 'hysteria' || Number(value) > 0
			? true : _('Hysteria v1 requires a positive upload and download bandwidth.');
	};
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_up_mbps', _('Max upload speed'),
		_('Max upload speed in Mbps.'));
	o.datatype = 'uinteger';
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.validate = function(section_id, value) {
		return !section_id || this.section.formvalue(section_id, 'type') !== 'hysteria' || Number(value) > 0
			? true : _('Hysteria v1 requires a positive upload and download bandwidth.');
	};
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_stream_receive_window', _('QUIC stream receive window'),
		_('The QUIC stream-level flow control window for receiving data.'));
	o.datatype = 'uinteger';
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_connection_receive_window', _('QUIC connection receive window'),
		_('The QUIC connection-level flow control window for receiving data.'));
	o.datatype = 'uinteger';
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.modalonly = true;

	o = s.option(form.Flag, 'hysteria_disable_path_mtu_discovery', _('Disable path MTU discovery'),
		_('Disables Path MTU Discovery (RFC 8899). Packets will then be at most 1252 (IPv4) / 1232 (IPv6) bytes in size.'));
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.modalonly = true;
	/* Hysteria (2) config end */

	/* Shadowsocks config start */
	o = s.option(form.ListValue, 'shadowsocks_encrypt_method', _('Encrypt method'));
	for (let i of sb.shadowsocks_encrypt_methods)
		o.value(i);
	/* Stream ciphers */
	o.value('aes-128-ctr');
	o.value('aes-192-ctr');
	o.value('aes-256-ctr');
	o.value('aes-128-cfb');
	o.value('aes-192-cfb');
	o.value('aes-256-cfb');
	o.value('chacha20');
	o.value('chacha20-ietf');
	o.value('rc4-md5');
	o.default = 'aes-128-gcm';
	o.depends('type', 'shadowsocks');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.ListValue, 'shadowsocks_plugin', _('Plugin'));
	o.value('', _('None'));
	o.value('obfs-local');
	o.value('v2ray-plugin');
	o.depends('type', 'shadowsocks');
	o.modalonly = true;

	o = s.option(form.Value, 'shadowsocks_plugin_opts', _('Plugin opts'));
	o.depends('shadowsocks_plugin', 'obfs-local');
	o.depends('shadowsocks_plugin', 'v2ray-plugin');
	o.modalonly = true;
	/* Shadowsocks config end */

	/* ShadowTLS config */
	o = s.option(form.ListValue, 'shadowtls_version', _('ShadowTLS version'));
	o.value('1', _('v1'));
	o.value('2', _('v2'));
	o.value('3', _('v3'));
	o.default = '1';
	o.depends('type', 'shadowtls');
	o.rmempty = false;
	o.modalonly = true;

	/* SOCKS config */
	o = s.option(form.ListValue, 'socks_version', _('SOCKS version'));
	o.value('4', _('SOCKS4'));
	o.value('4a', _('SOCKS4A'));
	o.value('5', _('SOCKS5'));
	o.default = '5';
	o.depends('type', 'socks');
	o.rmempty = false;
	o.modalonly = true;

	/* SSH config start */
	o = s.option(form.Value, 'ssh_client_version', _('Client version'),
		_('Random version will be used if empty.'));
	o.depends('type', 'ssh');
	o.modalonly = true;

	o = s.option(form.DynamicList, 'ssh_host_key', _('Host key'),
		_('Accept any if empty.'));
	o.depends('type', 'ssh');
	o.modalonly = true;

	o = s.option(form.DynamicList, 'ssh_host_key_algo', _('Host key algorithms'))
	o.depends('type', 'ssh');
	o.modalonly = true;

	o = s.option(form.DynamicList, 'ssh_priv_key', _('Private key'));
	o.password = true;
	o.depends('type', 'ssh');
	o.modalonly = true;

	o = s.option(form.Value, 'ssh_priv_key_pp', _('Private key passphrase'));
	o.password = true;
	o.depends('type', 'ssh');
	o.modalonly = true;
	/* SSH config end */

	/* TUIC config start */
	o = s.option(form.Value, 'uuid', _('UUID'));
	o.password = true;
	o.depends('type', 'tuic');
	o.depends('type', 'vless');
	o.depends('type', 'vmess');
	o.validate = sb.validateUUID;
	o.modalonly = true;

	o = s.option(form.ListValue, 'tuic_congestion_control', _('Congestion control algorithm'),
		_('QUIC congestion control algorithm.'));
	o.value('cubic', _('CUBIC'));
	o.value('new_reno', _('New Reno'));
	o.value('bbr', _('BBR'));
	o.default = 'cubic';
	o.depends('type', 'tuic');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.ListValue, 'tuic_udp_relay_mode', _('UDP relay mode'),
		_('UDP packet relay mode.'));
	o.value('', _('Default'));
	o.value('native', _('Native'));
	o.value('quic', _('QUIC'));
	o.depends('type', 'tuic');
	o.modalonly = true;

	o = s.option(form.Flag, 'tuic_udp_over_stream', _('UDP over stream'),
		_('This is the TUIC port of the UDP over TCP protocol, designed to provide a QUIC stream based UDP relay mode that TUIC does not provide.'));
	o.depends({'type': 'tuic','tuic_udp_relay_mode': ''});
	o.modalonly = true;

	o = s.option(form.Flag, 'tuic_enable_zero_rtt', _('Enable 0-RTT handshake'),
		_('Enable 0-RTT QUIC connection handshake on the client side. This is not impacting much on the performance, as the protocol is fully multiplexed.<br/>' +
			'Disabling this is highly recommended, as it is vulnerable to replay attacks.'));
	o.depends('type', 'tuic');
	o.modalonly = true;

	o = s.option(form.Value, 'tuic_heartbeat', _('Heartbeat interval'),
		_('Interval for sending heartbeat packets for keeping the connection alive (in seconds).'));
	o.datatype = 'uinteger';
	o.default = '10';
	o.depends('type', 'tuic');
	o.modalonly = true;
	/* TUIC config end */

	/* VMess / VLESS config start */
	o = s.option(form.ListValue, 'vless_flow', _('Flow'));
	o.value('', _('None'));
	o.value('xtls-rprx-vision');
	o.depends('type', 'vless');
	o.modalonly = true;

	o = s.option(form.Value, 'vmess_alterid', _('Alter ID'),
		_('Legacy protocol support (VMess MD5 Authentication) is provided for compatibility purposes only, use of alterId > 1 is not recommended.'));
	o.datatype = 'uinteger';
	o.depends('type', 'vmess');
	o.modalonly = true;

	o = s.option(form.ListValue, 'vmess_encrypt', _('Encrypt method'));
	o.value('auto');
	o.value('none');
	o.value('zero');
	o.value('aes-128-gcm');
	o.value('chacha20-poly1305');
	o.default = 'auto';
	o.depends('type', 'vmess');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Flag, 'vmess_global_padding', _('Global padding'),
		_('Protocol parameter. Will waste traffic randomly if enabled (enabled by default in v2ray and cannot be disabled).'));
	o.default = o.enabled;
	o.depends('type', 'vmess');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Flag, 'vmess_authenticated_length', _('Authenticated length'),
		_('Protocol parameter. Enable length block encryption.'));
	o.depends('type', 'vmess');
	o.modalonly = true;
	/* VMess config end */

	/* Transport config start */
	o = s.option(form.ListValue, 'transport', _('Transport'),
		_('No TCP transport, plain HTTP is merged into the HTTP transport.'));
	o.value('', _('None'));
	o.value('grpc', _('gRPC'));
	o.value('http', _('HTTP'));
	o.value('httpupgrade', _('HTTPUpgrade'));
	o.value('quic', _('QUIC'));
	o.value('ws', _('WebSocket'));
	o.depends('type', 'trojan');
	o.depends('type', 'vless');
	o.depends('type', 'vmess');
	o.onchange = function(ev, section_id, value) {
		let desc = this.map.findElement('id', 'cbid.sbproxy.%s.transport'.format(section_id)).nextElementSibling;
		if (value === 'http')
			desc.innerHTML = _('TLS is not enforced. If TLS is not configured, plain HTTP 1.1 is used.');
		else if (value === 'quic')
			desc.innerHTML = _('No additional encryption support: It\'s basically duplicate encryption.');
		else
			desc.innerHTML = _('No TCP transport, plain HTTP is merged into the HTTP transport.');

		let tls = this.map.findElement('id', 'cbid.sbproxy.%s.tls'.format(section_id)).firstElementChild;
		if ((value === 'http' && tls.checked) || (value === 'grpc' && !features.with_grpc)) {
			this.map.findElement('id', 'cbid.sbproxy.%s.http_idle_timeout'.format(section_id)).nextElementSibling.innerHTML =
				_('Specifies the period of time (in seconds) after which a health check will be performed using a ping frame if no frames have been received on the connection.<br/>' +
					'Please note that a ping response is considered a received frame, so if there is no other traffic on the connection, the health check will be executed every interval.');

			this.map.findElement('id', 'cbid.sbproxy.%s.http_ping_timeout'.format(section_id)).nextElementSibling.innerHTML =
				_('Specifies the timeout duration (in seconds) after sending a PING frame, within which a response must be received.<br/>' +
					'If a response to the PING frame is not received within the specified timeout duration, the connection will be closed.');
		} else if (value === 'grpc' && features.with_grpc) {
			this.map.findElement('id', 'cbid.sbproxy.%s.http_idle_timeout'.format(section_id)).nextElementSibling.innerHTML =
				_('If the transport doesn\'t see any activity after a duration of this time (in seconds), it pings the client to check if the connection is still active.');

			this.map.findElement('id', 'cbid.sbproxy.%s.http_ping_timeout'.format(section_id)).nextElementSibling.innerHTML =
				_('The timeout (in seconds) that after performing a keepalive check, the client will wait for activity. If no activity is detected, the connection will be closed.');
		}
	}
	o.modalonly = true;

	/* gRPC config start */
	o = s.option(form.Value, 'grpc_servicename', _('gRPC service name'));
	o.depends('transport', 'grpc');
	o.modalonly = true;

	if (features.with_grpc) {
		o = s.option(form.Flag, 'grpc_permit_without_stream', _('gRPC permit without stream'),
			_('If enabled, the client transport sends keepalive pings even with no active connections.'));
		o.depends('transport', 'grpc');
		o.modalonly = true;
	}
	/* gRPC config end */

	/* HTTP(Upgrade) config start */
	o = s.option(form.DynamicList, 'http_host', _('Host'));
	o.datatype = 'hostname';
	o.depends('transport', 'http');
	o.modalonly = true;

	o = s.option(form.Value, 'httpupgrade_host', _('Host'));
	o.datatype = 'hostname';
	o.depends('transport', 'httpupgrade');
	o.modalonly = true;

	o = s.option(form.Value, 'http_path', _('Path'));
	o.depends('transport', 'http');
	o.depends('transport', 'httpupgrade');
	o.modalonly = true;

	o = s.option(form.Value, 'http_method', _('Method'));
	o.value('GET', _('GET'));
	o.value('PUT', _('PUT'));
	o.depends('transport', 'http');
	o.modalonly = true;

	o = s.option(form.Value, 'http_idle_timeout', _('Idle timeout'),
		_('Specifies the period of time (in seconds) after which a health check will be performed using a ping frame if no frames have been received on the connection.<br/>' +
			'Please note that a ping response is considered a received frame, so if there is no other traffic on the connection, the health check will be executed every interval.'));
	o.datatype = 'uinteger';
	o.depends('transport', 'grpc');
	o.depends({'transport': 'http', 'tls': '1'});
	o.modalonly = true;

	o = s.option(form.Value, 'http_ping_timeout', _('Ping timeout'),
		_('Specifies the timeout duration (in seconds) after sending a PING frame, within which a response must be received.<br/>' +
			'If a response to the PING frame is not received within the specified timeout duration, the connection will be closed.'));
	o.datatype = 'uinteger';
	o.depends('transport', 'grpc');
	o.depends({'transport': 'http', 'tls': '1'});
	o.modalonly = true;
	/* HTTP config end */

	/* WebSocket config start */
	o = s.option(form.Value, 'ws_host', _('Host'));
	o.depends('transport', 'ws');
	o.modalonly = true;

	o = s.option(form.Value, 'ws_path', _('Path'));
	o.depends('transport', 'ws');
	o.modalonly = true;

	o = s.option(form.Value, 'websocket_early_data', _('Early data'),
		_('Allowed payload size is in the request.'));
	o.datatype = 'uinteger';
	o.value('2048');
	o.depends('transport', 'ws');
	o.modalonly = true;

	o = s.option(form.Value, 'websocket_early_data_header', _('Early data header name'));
	o.value('Sec-WebSocket-Protocol');
	o.depends('transport', 'ws');
	o.modalonly = true;
	/* WebSocket config end */

	o = s.option(form.ListValue, 'packet_encoding', _('Packet encoding'));
	o.value('', _('None'));
	o.value('packetaddr', _('packet addr (v2ray-core v5+)'));
	o.value('xudp', _('XUDP (Xray-core)'));
	o.depends('type', 'vless');
	o.depends('type', 'vmess');
	o.modalonly = true;
	/* Transport config end */

	/* Wireguard config start */
	o = s.option(form.DynamicList, 'wireguard_local_address', _('Local address'),
		_('List of IP (v4 or v6) addresses prefixes to be assigned to the interface.'));
	o.datatype = 'cidr';
	o.depends('type', 'wireguard');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Value, 'wireguard_private_key', _('Private key'),
		_('WireGuard requires base64-encoded private keys.'));
	o.password = true;
	o.depends('type', 'wireguard');
	o.validate = L.bind(sb.validateBase64Key, this, 44);
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Value, 'wireguard_peer_public_key', _('Peer public key'),
		_('WireGuard peer public key.'));
	o.depends('type', 'wireguard');
	o.validate = L.bind(sb.validateBase64Key, this, 44);
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Value, 'wireguard_pre_shared_key', _('Pre-shared key'),
		_('WireGuard pre-shared key.'));
	o.password = true;
	o.depends('type', 'wireguard');
	o.validate = L.bind(sb.validateBase64Key, this, 44);
	o.modalonly = true;

	o = s.option(form.DynamicList, 'wireguard_reserved', _('Reserved field bytes'));
	o.datatype = 'integer';
	o.depends('type', 'wireguard');
	o.modalonly = true;

	o = s.option(form.Value, 'wireguard_mtu', _('MTU'));
	o.datatype = 'range(0,9000)';
	o.placeholder = '1408';
	o.depends('type', 'wireguard');
	o.modalonly = true;

	o = s.option(form.Value, 'wireguard_persistent_keepalive_interval', _('Persistent keepalive interval'),
		_('In seconds. Disabled by default.'));
	o.datatype = 'uinteger';
	o.depends('type', 'wireguard');
	o.modalonly = true;
	/* Wireguard config end */

	/* Mux config start */
	o = s.option(form.Flag, 'multiplex', _('Multiplex'));
	o.depends('type', 'shadowsocks');
	o.depends('type', 'trojan');
	o.depends('type', 'vless');
	o.depends('type', 'vmess');
	o.modalonly = true;

	o = s.option(form.ListValue, 'multiplex_protocol', _('Protocol'),
		_('Multiplex protocol.'));
	o.value('h2mux');
	o.value('smux');
	o.value('yamux');
	o.default = 'h2mux';
	o.depends('multiplex', '1');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Value, 'multiplex_max_connections', _('Maximum connections'));
	o.datatype = 'uinteger';
	o.depends('multiplex', '1');
	o.modalonly = true;

	o = s.option(form.Value, 'multiplex_min_streams', _('Minimum streams'),
		_('Minimum multiplexed streams in a connection before opening a new connection.'));
	o.datatype = 'uinteger';
	o.depends('multiplex', '1');
	o.modalonly = true;

	o = s.option(form.Value, 'multiplex_max_streams', _('Maximum streams'),
		_('Maximum multiplexed streams in a connection before opening a new connection.<br/>' +
			'Conflict with <code>%s</code> and <code>%s</code>.').format(
				_('Maximum connections'), _('Minimum streams')));
	o.datatype = 'uinteger';
	o.depends({'multiplex': '1', 'multiplex_max_connections': '', 'multiplex_min_streams': ''});
	o.modalonly = true;

	o = s.option(form.Flag, 'multiplex_padding', _('Enable padding'));
	o.depends('multiplex', '1');
	o.modalonly = true;

	o = s.option(form.Flag, 'multiplex_brutal', _('Enable TCP Brutal'),
		_('Enable TCP Brutal congestion control algorithm.'));
	o.depends('multiplex', '1');
	o.modalonly = true;

	o = s.option(form.Value, 'multiplex_brutal_down', _('Download bandwidth'),
		_('Download bandwidth in Mbps.'));
	o.datatype = 'uinteger';
	o.depends('multiplex_brutal', '1');
	o.modalonly = true;

	o = s.option(form.Value, 'multiplex_brutal_up', _('Upload bandwidth'),
		_('Upload bandwidth in Mbps.'));
	o.datatype = 'uinteger';
	o.depends('multiplex_brutal', '1');
	o.modalonly = true;
	/* Mux config end */

	/* TLS config start */
	o = s.option(form.Flag, 'tls', _('TLS'));
	o.depends('type', 'anytls');
	o.depends('type', 'http');
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.depends('type', 'shadowtls');
	o.depends('type', 'trojan');
	o.depends('type', 'tuic');
	o.depends('type', 'vless');
	o.depends('type', 'vmess');
	o.validate = function(section_id, _value) {
		if (section_id) {
			let type = this.map.lookupOption('type', section_id)[0].formvalue(section_id);
			let transport_options = this.map.lookupOption('transport', section_id);
			let transport = transport_options?.[0]?.formvalue(section_id);
			let tls = this.map.findElement('id', 'cbid.sbproxy.%s.tls'.format(section_id)).firstElementChild;

			if (['anytls', 'hysteria', 'hysteria2', 'shadowtls', 'tuic'].includes(type) || transport === 'quic') {
				tls.checked = true;
				tls.disabled = true;
			} else {
				tls.disabled = null;
			}
		}

		return true;
	}
	o.modalonly = true;

	o = s.option(form.Value, 'tls_sni', _('TLS SNI'),
		_('Used to verify the hostname on the returned certificates unless insecure is given.'));
	o.depends('tls', '1');
	o.modalonly = true;

	o = s.option(form.DynamicList, 'tls_alpn', _('TLS ALPN'),
		_('List of supported application level protocols, in order of preference.'));
	o.depends('tls', '1');
	o.modalonly = true;

	o = s.option(form.Flag, 'tls_insecure', _('Allow insecure'),
		_('Allow insecure connection at TLS client.') +
		'<br/>' +
		_('This is <strong>DANGEROUS</strong>, your traffic is almost like <strong>PLAIN TEXT</strong>! Use at your own risk!'));
	o.depends('tls', '1');
	o.onchange = allowInsecureConfirm;
	o.modalonly = true;

	o = s.option(form.ListValue, 'tls_min_version', _('Minimum TLS version'),
		_('The minimum TLS version that is acceptable.'));
	o.value('', _('Default'));
	for (let i of sb.tls_versions)
		o.value(i);
	o.depends('tls', '1');
	o.modalonly = true;

	o = s.option(form.ListValue, 'tls_max_version', _('Maximum TLS version'),
		_('The maximum TLS version that is acceptable.'));
	o.value('', _('Default'));
	for (let i of sb.tls_versions)
		o.value(i);
	o.depends('tls', '1');
	o.modalonly = true;

	o = s.option(sb.CBIStaticList, 'tls_cipher_suites', _('Cipher suites'),
		_('The elliptic curves that will be used in an ECDHE handshake, in preference order. If empty, the default will be used.'));
	for (let i of sb.tls_cipher_suites)
		o.value(i);
	o.depends('tls', '1');
	o.optional = true;
	o.modalonly = true;

	o = s.option(form.Flag, 'tls_self_sign', _('Append self-signed certificate'),
		_('If you have the root certificate, use this option instead of allowing insecure.'));
	o.depends('tls_insecure', '0');
	o.modalonly = true;

	o = s.option(form.Value, 'tls_cert_path', _('Certificate path'),
		_('The path to the server certificate, in PEM format.'));
	o.value('/etc/sbproxy/certs/client_ca.pem');
	o.depends('tls_self_sign', '1');
	o.validate = sb.validateCertificatePath;
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Button, '_upload_cert', _('Upload certificate'),
		_('<strong>Save your configuration before uploading files!</strong>'));
	o.inputstyle = 'action';
	o.inputtitle = _('Upload...');
	o.depends({'tls_self_sign': '1', 'tls_cert_path': '/etc/sbproxy/certs/client_ca.pem'});
	o.onclick = L.bind(sb.uploadCertificate, this, _('certificate'), 'client_ca');
	o.modalonly = true;

	o = s.option(form.Flag, 'tls_ech', _('Enable ECH'),
		_('ECH (Encrypted Client Hello) is a TLS extension that allows a client to encrypt the first part of its ClientHello message.'));
	o.depends('tls', '1');
	o.modalonly = true;

	o = s.option(form.Value, 'tls_ech_config_path', _('ECH config path'),
		_('The path to the ECH config, in PEM format. If empty, load from DNS will be attempted.'));
	o.value('/etc/sbproxy/certs/client_ech_conf.pem');
	o.depends('tls_ech', '1');
	o.modalonly = true;

	o = s.option(form.Button, '_upload_ech_config', _('Upload ECH config'),
		_('<strong>Save your configuration before uploading files!</strong>'));
	o.inputstyle = 'action';
	o.inputtitle = _('Upload...');
	o.depends({'tls_ech': '1', 'tls_ech_config_path': '/etc/sbproxy/certs/client_ech_conf.pem'});
	o.onclick = L.bind(sb.uploadCertificate, this, _('ECH config'), 'client_ech_conf');
	o.modalonly = true;

	if (features.with_utls) {
		o = s.option(form.ListValue, 'tls_utls', _('uTLS fingerprint'),
			_('uTLS is a fork of "crypto/tls", which provides ClientHello fingerprinting resistance.'));
		o.value('', _('Disable'));
		o.value('360');
		o.value('android');
		o.value('chrome');
		o.value('chrome_padding_psk_shuffle');
		o.value('chrome_pq');
		o.value('chrome_pq_psk');
		o.value('chrome_psk');
		o.value('chrome_psk_shuffle');
		o.value('edge');
		o.value('firefox');
		o.value('ios');
		o.value('qq');
		o.value('random');
		o.value('randomized');
		o.value('safari');
		o.depends({'tls': '1', 'type': /^((?!hysteria2?|tuic$).)+$/});
		o.validate = function(section_id, value) {
			if (section_id) {
				let tls_reality = this.map.findElement('id', 'cbid.sbproxy.%s.tls_reality'.format(section_id)).firstElementChild;
				if (tls_reality.checked && !value)
					return _('Expecting: %s').format(_('non-empty value'));

				let vless_flow = this.map.lookupOption('vless_flow', section_id)[0].formvalue(section_id);
				if ((tls_reality.checked || vless_flow) && ['360', 'android'].includes(value))
					return _('Unsupported fingerprint!');
			}

			return true;
		}
		o.modalonly = true;

		o = s.option(form.Flag, 'tls_reality', _('REALITY'));
		o.depends({'tls': '1', 'type': 'anytls'});
		o.depends({'tls': '1', 'type': 'vless'});
		o.modalonly = true;

		o = s.option(form.Value, 'tls_reality_public_key', _('REALITY public key'));
		o.password = true;
		o.depends('tls_reality', '1');
		o.rmempty = false;
		o.modalonly = true;

		o = s.option(form.Value, 'tls_reality_short_id', _('REALITY short ID'));
		o.password = true;
		o.depends('tls_reality', '1');
		o.modalonly = true;
	}

	o = s.option(sb.CBIStaticList, 'tls_curve_preferences', _('TLS curve preferences'),
		_('Preferred TLS key exchange curves. Leave empty to use the core default.'));
	o.value('X25519');
	o.value('X25519MLKEM768');
	o.value('P256');
	o.value('P384');
	o.value('P521');
	o.depends('tls', '1');
	o.optional = true;
	o.modalonly = true;

	o = s.option(form.Value, 'tls_handshake_timeout', _('TLS handshake timeout'),
		_('Maximum TLS handshake duration in seconds. Leave empty for the core default.'));
	o.datatype = 'uinteger';
	o.depends('tls', '1');
	o.modalonly = true;
	/* TLS config end */

	/* Extra settings start */
	o = s.option(form.Value, 'connect_timeout', _('Connection timeout'),
		_('Maximum outbound connection establishment time in seconds. Leave empty for the core default.'));
	o.datatype = 'uinteger';
	o.modalonly = true;

	o = s.option(form.Flag, 'disable_tcp_keep_alive', _('Disable TCP keepalive'));
	o.depends('type', /^(anytls|direct|http|shadowsocks|shadowtls|socks|ssh|trojan|vless|vmess)$/);
	o.modalonly = true;

	o = s.option(form.Value, 'tcp_keep_alive', _('TCP keepalive idle time'),
		_('Idle time in seconds before TCP keepalive probes begin. Leave empty for the core default.'));
	o.datatype = 'uinteger';
	o.depends({'type': /^(anytls|direct|http|shadowsocks|shadowtls|socks|ssh|trojan|vless|vmess)$/, 'disable_tcp_keep_alive': '0'});
	o.modalonly = true;

	o = s.option(form.Value, 'tcp_keep_alive_interval', _('TCP keepalive interval'),
		_('Interval in seconds between TCP keepalive probes. Leave empty for the core default.'));
	o.datatype = 'uinteger';
	o.depends({'type': /^(anytls|direct|http|shadowsocks|shadowtls|socks|ssh|trojan|vless|vmess)$/, 'disable_tcp_keep_alive': '0'});
	o.modalonly = true;

	o = s.option(form.Flag, 'tcp_fast_open', _('TCP fast open'));
	o.modalonly = true;

	o = s.option(form.Flag, 'tcp_multi_path', _('TCP multi-path'));
	o.modalonly = true;

	o = s.option(form.Flag, 'udp_fragment', _('UDP fragment'),
		_('Enable UDP fragmentation.'));
	o.modalonly = true;

	o = s.option(form.Flag, 'udp_over_tcp', _('UDP over TCP'),
		_('Enable the SUoT protocol, requires server support. Conflict with multiplex.'));
	o.depends('type', 'socks');
	o.depends({'type': 'shadowsocks', 'multiplex': '0'});
	o.modalonly = true;

	o = s.option(form.ListValue, 'udp_over_tcp_version', _('SUoT version'));
	o.value('1', _('v1'));
	o.value('2', _('v2'));
	o.default = '2';
	o.depends('udp_over_tcp', '1');
	o.modalonly = true;
	/* Extra settings end */

	return s;
}

const callCurrentNode = rpc.declare({
	object: 'luci.sbproxy',
	method: 'current_node_get',
	expect: { '': {} }
});

const callWriteAccess = rpc.declare({
	object: 'session',
	method: 'access',
	params: ['scope', 'object', 'function'],
	expect: { access: false }
});

const MANUAL_SOURCE = 'manual';
const NODE_PAGE_SIZE = 50;
const SOURCE_SESSION_KEY = 'sbproxy.node.source';
const UPDATE_TICKET_KEY = 'sbproxy.node.updateTicket';

function getNodeSources(urls, nodes) {
	const sources = new Map([[MANUAL_SOURCE, { id: MANUAL_SOURCE, title: _('Manual nodes'), nodes: [] }]]);
	for (const address of urls) {
		const group = sb.calcStringMD5(address.replace(/#.*$/, ''));
		if (sources.has(group))
			continue;
		let title = _('Subscription');
		try {
			const url = new URL(address);
			title = url.hostname || title;
			if (url.hash.length > 1) {
				const fragment = url.hash.slice(1);
				try { title = decodeURIComponent(fragment); }
				catch (e) { title = fragment; }
			}
		} catch (e) { /* Invalid legacy constants still have a stable group. */ }
		sources.set(group, { id: group, title, nodes: [] });
	}
	const titleCounts = new Map();
	for (const { title } of sources.values())
		titleCounts.set(title, (titleCounts.get(title) || 0) + 1);
	const titlePositions = new Map();
	for (const source of sources.values()) {
		const title = source.title;
		if (titleCounts.get(title) > 1) {
			const position = (titlePositions.get(title) || 0) + 1;
			titlePositions.set(title, position);
			source.title = title + ' · ' + position;
		}
	}
	const byId = new Map();
	for (const node of nodes) {
		const source = sources.get(node.grouphash || MANUAL_SOURCE);
		if (!source)
			continue;
		const id = node['.name'];
		const label = node.label || id;
		const item = { id, label, search: normalizeNodeName(label), source, node };
		source.nodes.push(item);
		byId.set(id, item);
	}
	for (const source of sources.values()) {
		const names = new Map();
		for (const item of source.nodes)
			names.set(item.label, (names.get(item.label) || 0) + 1);
		for (const item of source.nodes)
			item.duplicate = names.get(item.label) > 1;
	}
	return { sources, byId };
}

function chooseNodeSource(sources, preferred, main) {
	if (sources.has(preferred))
		return preferred;
	return main?.source.id ?? Array.from(sources.values()).find(source => source.nodes.length)?.id ?? MANUAL_SOURCE;
}

function normalizeNodeName(value) {
	return value.normalize('NFKC').trim().toLocaleLowerCase();
}

function filterNodeList(source, query) {
	const needle = normalizeNodeName(query);
	return needle ? source.nodes.filter(item => item.search.includes(needle)) : source.nodes;
}

function createNodeProbeController(readSettings, probe, onChange) {
	const rows = new Map();
	let active = null;
	return {
		get: id => rows.get(id),
		forget: id => rows.delete(id),
		get active() { return active; },
		async test(ids, scope) {
			if (active || !ids.length)
				return false;
			ids = Array.from(new Set(ids));
			const job = { scope, total: ids.length, done: 0, failures: 0, batchSize: null, error: null };
			active = job;
			for (const id of ids)
				rows.set(id, { state: NODE_LATENCY_ROW_STATES.QUEUED });
			onChange(job, null, false);
			try {
				const settings = await readSettings().catch(() => null);
				job.batchSize = settings?.node_batch_size === 16 ? 16 : 4;
				onChange(job, null, false);
				await runNodeLatencyBatches(ids, job.batchSize, probe, (id, result, code) => {
					const row = result?.tested === false
						? { state: NODE_LATENCY_ROW_STATES.UNTESTED }
						: resolveNodeLatencyResult(result || { error: { code } });
					if (!NODE_LATENCY_RESULT_STATES.includes(row.state)) {
						row.state = NODE_LATENCY_ROW_STATES.ERROR;
						row.error = { code: 'invalid_response' };
					}
					rows.set(id, row);
					job.done++;
					if (row.state !== NODE_LATENCY_ROW_STATES.SUCCESS)
						job.failures++;
					if (!result && code !== 'invalid_response')
						job.error = code;
					onChange(job, id, false);
				}, (size, batch) => {
					for (const id of batch)
						rows.set(id, { state: NODE_LATENCY_ROW_STATES.QUEUED });
					job.batchSize = size;
					onChange(job, null, false);
				}, batch => {
					for (const id of batch) {
						rows.set(id, { state: NODE_LATENCY_ROW_STATES.TESTING });
						onChange(job, id, false);
					}
				});
			} finally {
				active = null;
				onChange(job, null, true);
			}
			return true;
		}
	};
}

function nodeButton(label, onClick, style, attrs) {
	return E('button', Object.assign({
		type: 'button', class: 'cbi-button' + (style ? ' cbi-button-' + style : ''),
		click: async ev => {
			try { await onClick(ev); }
			catch (error) { ui.addNotification(null, E('p', {}, [ error.message ]), 'error'); }
		}
	}, attrs), [ label ]);
}

function createConfigDraft(config, type, id, input, readonly, setup) {
	// Parse in isolation. LuCI may parse several fields before finding an invalid one.
	const map = new form.JSONMap({ [type]: [{ ...input, '.name': id }] });
	map.config = config;
	map.parsechain = [config];
	map.readonly = readonly;
	const section = map.section(form.NamedSection, id, type);
	setup(section);
	return { map, section, id };
}

function formSignature(draft) {
	const values = draft.section.children.map(option => option.formvalue(draft.id));
	const input = Array.from(draft.map.root.querySelectorAll('.cbi-dynlist .add-item input[type="text"]'), element => element.value);
	return JSON.stringify([values, input]);
}

function focusInvalid(root, fallback) {
	const invalid = Array.from(root.querySelectorAll('.cbi-input-invalid'))
		.find(element => !element.closest('.hidden'));
	const target = invalid ? (invalid.matches('input, select, textarea, button') ? invalid :
		invalid.querySelector('input:not([type="hidden"]), select, textarea, [tabindex]')) : null;
	if (target) {
		const disclosure = target.closest('details');
		if (disclosure)
			disclosure.open = true;
		(window.requestAnimationFrame || setTimeout)(() => target.focus());
	} else {
		fallback?.focus();
	}
}

function pendingListInput(draft) {
	return Array.from(draft.map.root.querySelectorAll('.cbi-dynlist .add-item input[type="text"]'))
		.find(input => input.value.trim() && !input.closest('.hidden'));
}

async function readConfigDraft(draft) {
	const pending = pendingListInput(draft);
	if (pending) {
		const disclosure = pending.closest('details');
		if (disclosure)
			disclosure.open = true;
		pending.focus();
		throw Object.assign(new Error(_('Add the pending list entry with + or clear the input before saving.')), { field: pending });
	}
	draft.map.checkDepends();
	await draft.map.parse();
	return draft.map.data.get(draft.map.config, draft.id);
}

function writeConfigDraft(config, id, before, after, options) {
	for (const { option: key } of options) {
		if (!key.startsWith('_') && JSON.stringify(before?.[key]) !== JSON.stringify(after[key]))
			uci.set(config, id, key, after[key] ?? null);
	}
}

function guardSubscriptionTouchRemoval(list) {
	const removeTarget = event => {
		const item = event.target.closest('.item');
		if (item?.parentElement !== list)
			return null;
		const rect = item.getBoundingClientRect();
		const width = parseFloat(window.getComputedStyle(item, '::after').width);
		return event.clientX >= rect.right - width && event.clientX <= rect.right &&
			event.clientY >= rect.top && event.clientY <= rect.bottom ? item : null;
	};
	let touch;
	list.addEventListener('pointerdown', event => {
		if (event.isPrimary)
			touch = event.pointerType === 'touch' ? { id: event.pointerId, start: removeTarget(event) } : null;
	}, true);
	list.addEventListener('pointerup', event => {
		if (touch?.id === event.pointerId)
			touch.end = removeTarget(event);
	}, true);
	list.addEventListener('pointercancel', event => {
		if (touch?.id === event.pointerId)
			touch = null;
	}, true);
	list.addEventListener('click', event => {
		if (event.pointerType !== 'touch' && !(touch && event.detail && !event.pointerType))
			return;
		// Older LuCI removes on any row click, and browsers can adjust touch click coordinates.
		const item = event.target.closest('.item');
		if (item?.parentElement === list && (item !== touch?.start || item !== touch?.end))
			event.stopImmediatePropagation();
		touch = null;
	}, true);
}

function renderSubscriptionSettings(s) {
	let o;

	o = s.option(form.Flag, 'auto_update', _('Auto update'),
		_('Auto update subscriptions and resources.'));
	o.rmempty = false;

	o = s.option(form.Value, 'auto_update_time', _('Cron expression'),
		_('Minutes (0-59), hours (0-23), days (1-31), months (1-12), weekdays (0-6).') +
		'<br/>' +
		'<a target="_blank" rel="noreferrer noopener" href="https://www.toolbox365.cn/tools/cron/">' +
		_('Cron expression online generator') + '</a>');
	o.default = '0 */6 * * *';
	o.placeholder = '0 */6 * * *';
	o.rmempty = false;
	o.validate = validateCronExpression;

	o = s.option(form.Flag, 'update_via_proxy', _('Update via proxy'),
		_('Update resources and subscriptions via proxy.'));
	o.rmempty = false;

	o = s.option(form.DynamicList, 'subscription_url', _('Subscription URLs'),
		_('Support Hysteria, Shadowsocks, Trojan, v2rayN (VMess), and XTLS (VLESS) online configuration delivery standard.'));
	o.validate = function(section_id, value) {
		if (section_id && value) {
			try {
				if (!new URL(value).hostname)
					return _('Expecting: %s').format(_('valid URL'));
			} catch (e) {
				return _('Expecting: %s').format(_('valid URL'));
			}
		}
		return true;
	};

	o = s.option(form.ListValue, 'filter_nodes', _('Filter nodes'),
		_('Drop/keep specific nodes from subscriptions.'));
	o.value('disabled', _('Disable'));
		o.value('blacklist', _('Blacklist mode'));
		o.value('whitelist', _('Whitelist mode'));
		o.default = 'disabled';
		o.rmempty = false;

		o = s.option(form.DynamicList, 'filter_keywords', _('Filter keywords'),
			_('Drop/keep nodes that contain the specific keywords. <a target="_blank" href="https://www.toolbox365.cn/tools/regex/">Regex</a> is supported.'));
		o.depends({'filter_nodes': 'disabled', '!reverse': true});
		o.rmempty = false;

		o = s.option(form.Value, 'user_agent', _('User-Agent'));
		o.default = 'sbproxy';
		o.placeholder = 'sbproxy';
		o.rmempty = false;

		o = s.option(form.Flag, 'allow_insecure', _('Allow insecure'),
			_('Allow insecure connection by default when adding nodes from subscriptions.') +
			'<br/>' +
			_('This is <strong>DANGEROUS</strong>, your traffic is almost like <strong>PLAIN TEXT</strong>! Use at your own risk!'));
		o.rmempty = false;
		o.onchange = allowInsecureConfirm;

		o = s.option(form.ListValue, 'packet_encoding', _('Default packet encoding'));
		o.value('', _('None'));
		o.value('packetaddr', _('packet addr (v2ray-core v5+)'));
		o.value('xudp', _('XUDP (Xray-core)'));
}

async function runSubscriptionUpdate(exec, wait, ticket, onTicket = () => {}) {
	const command = '/etc/sbproxy/scripts/update_subscriptions.sh';
	let job = ticket;
	if (!job) {
		const response = await exec(command, ['--start']);
		if (response.code !== 0)
			return { ...response, alreadyRunning: response.code === 2 };
		job = (response.stdout || '').trim();
	}
	if (!/^[A-Za-z0-9]{12}$/.test(job))
		throw new Error(_('Invalid response'));
	onTicket(job);
	for (let attempt = 0; attempt < 300; attempt++) {
		const result = await exec(command, ['--status', job]);
		if (result.code !== 0 || (result.stdout || '').trim() !== 'pending')
			return result;
		await wait(2000);
	}
	throw new Error(_('Subscription update status timed out. The job may still be running.'));
}

function subscriptionUpdateFeedback(result) {
	return {
		error: result.alreadyRunning ? _('A subscription update is already running.') :
			result.code !== 0 ? (result.stderr || _('exit code %d').format(result.code)) : null,
		warning: (result.stdout || '').split(/\r?\n/).includes('partial-mihomo')
			? _('Some Mihomo proxy entries could not be read. Existing nodes from affected subscriptions were kept. See the SBProxy log for details.') : null
	};
}

class NodePage {
	constructor(config, features, readonly, pending) {
		this.config = config;
		this.features = features;
		this.readonly = readonly;
		this.pending = pending;
		this.settingsDirty = false;
		this.sourceId = session.getLocalData(SOURCE_SESSION_KEY);
		this.page = 0;
		this.busy = false;
		this.catalogStale = false;
		this.updateTicket = null;
		this.managing = false;
		this.rows = new Map();
		this.probes = createNodeProbeController(callProbeSettings, ids => callNodeLatencyTest(ids, true),
			(job, id, complete) => this.updateProbe(job, id, complete));
		this.status = E('p', { class: 'sbp-meta sbp-node-status sbp-notice', role: 'status' });
		this.draftNotice = E('p', { class: 'sbp-meta sbp-notice', role: 'status' });
		this.probeStatus = E('p', { id: 'sbp-node-probe-status', class: 'sbp-notice sbp-meta', role: 'status' });
		this.heading = E('h2', { tabindex: '-1' }, [ _('Node Settings') ]);
		this.manageButton = nodeButton(_('Subscription settings'), () => this.toggleSettings());
		this.summary = E('div', { class: 'sbp-summary sbp-node-summary' });
		this.source = E('select', {
			class: 'sbp-node-source', 'aria-label': _('Node source'), change: () => this.selectSource(this.source.value)
		});
		this.search = E('input', {
			type: 'search', placeholder: _('Search node names'), 'aria-label': _('Search node names'),
			input: () => {
				window.clearTimeout(this.searchTimer);
				this.searchTimer = window.setTimeout(() => {
					this.page = 0;
					this.renderList();
				}, 100);
			}
		});
		this.order = E('select', { class: 'sbp-node-sort', 'aria-label': _('Sort nodes'), change: () => { this.page = 0; this.renderList(); } }, [
			E('option', { value: 'config' }, [ _('Configured order') ]),
			E('option', { value: 'name' }, [ _('Name (ascending)') ]),
			E('option', { value: 'name-desc' }, [ _('Name (descending)') ]),
			E('option', { value: 'type' }, [ _('Type') ]),
			E('option', { value: 'address' }, [ _('Address') ]),
			E('option', { value: 'port' }, [ _('Port') ]),
			E('option', { value: 'delay' }, [ _('Latency') ])
		]);
		this.batch = nodeButton(_('Test current list'), () => {
			const source = this.catalog.sources.get(this.sourceId);
			const items = filterNodeList(source, this.search.value);
			if (!this.busy && !this.updateTicket && !this.catalogStale)
				return this.probes.test(items.map(item => item.id), source.title);
		}, 'action important', { 'aria-describedby': 'sbp-node-probe-status sbp-node-results' });
		this.results = E('p', { id: 'sbp-node-results', class: 'sbp-meta sbp-node-results', role: 'status' });
		this.items = E('ul', { class: 'sbp-list sbp-node-rows', 'aria-label': _('Nodes') });
		this.pagination = E('div', { class: 'sbp-actions sbp-node-pagination' });
		this.addButton = nodeButton(_('Add a node'), ev => this.addNode(ev.currentTarget), 'add');
		this.importButton = nodeButton(_('Import share links'), ev => this.importNodes(ev.currentTarget));
		this.manualActions = E('div', { class: 'sbp-actions sbp-node-manual' }, [ this.addButton, this.importButton ]);
		this.nodes = E('div', {}, [
			this.summary, this.draftNotice,
			E('div', { class: 'sbp-section sbp-node-list' }, [
				E('div', { class: 'sbp-toolbar sbp-node-tools' }, [this.source, this.order, this.search, this.batch]),
				this.probeStatus, this.results, this.items, this.pagination, this.manualActions
			])
		]);
		this.settingsFields = E('div');
		this.updateButton = nodeButton(_('Update nodes from subscriptions'), () => this.updateSubscriptions(), 'action important',
			{ 'aria-describedby': 'sbp-node-subscription-status' });
		this.removeSubscriptions = nodeButton(_('Remove all nodes from subscriptions'),
			ev => this.confirmRemove(ev.currentTarget, this.importedNodes, true), 'remove');
		this.settingsStatus = E('p', { id: 'sbp-node-subscription-status', class: 'sbp-meta sbp-node-status sbp-notice', role: 'status' });
		this.settingsError = E('p', { class: 'sbp-notice', 'data-state': 'error', role: 'alert', tabindex: '-1' });
		this.settingsActions = E('div', { class: 'sbp-node-sub-actions' }, [ this.settingsStatus, this.updateButton ]);
		this.danger = E('details', { class: 'sbp-node-advanced sbp-node-danger' }, [
			E('summary', {}, [ _('Remove subscription nodes') ]),
			E('p', { class: 'sbp-meta' }, [ _('Removes nodes from all subscriptions. Subscription URLs and manual nodes are kept.') ]),
			this.removeSubscriptions
		]);
		this.settings = E('div', { class: 'sbp-section sbp-node-settings', hidden: true }, [
			this.settingsError, this.settingsFields, this.danger
		]);
		this.root = E('div', { class: 'sbp-page sbp-page--node' }, [
			E('div', { class: 'sbp-toolbar sbp-node-heading' }, [this.heading, this.manageButton]),
			this.status, this.nodes, this.settings
		]);
	}

	async render() {
		this.refreshCatalog();
		await this.renderSettings();
		this.lookupAutomaticNode();
		const ticket = session.getLocalData(UPDATE_TICKET_KEY);
		if (!this.readonly && /^[A-Za-z0-9]{12}$/.test(ticket || '')) {
			this.setUpdateTicket(ticket);
			this.updateSubscriptions(ticket);
		}
		return this.root;
	}

	refreshCatalog() {
		const config = this.config;
		const nodes = uci.sections(config, 'node');
		const urls = L.toArray(uci.get(config, 'subscription', 'subscription_url'));
		this.mainId = uci.get(config, 'config', 'main_node') || 'nil';
		this.mode = uci.get(config, 'config', 'routing_mode') || 'bypass_mainland_china';
		this.smart = uci.get(config, 'config', 'main_urltest_smart') === '1';
		this.catalog = getNodeSources(urls, nodes);
		this.importedNodes = nodes.filter(node => node.grouphash).map(node => ({ id: node['.name'], label: node.label }));
		this.sourceId = chooseNodeSource(this.catalog.sources, this.sourceId, this.catalog.byId.get(this.mainId));
		this.urls = urls;
		dom.content(this.source, Array.from(this.catalog.sources.values(), source =>
			E('option', { value: source.id, title: source.title }, [ '%s (%d)'.format(source.title, source.nodes.length) ])));
		this.source.value = this.sourceId;
		this.renderSummary();
		this.renderList();
	}

	lookupAutomaticNode() {
		if (this.mainId !== 'urltest' || this.mode === 'disabled' || this.mode === 'custom')
			return;
		const request = L.resolveDefault(callCurrentNode(), null);
		this.automaticRequest = request;
		this.automatic = undefined;
		this.renderSummary();
		request.then(result => {
			if (this.automaticRequest !== request || this.mainId !== 'urltest')
				return;
			this.automatic = result?.mode === 'urltest' && !result.error ? result.active?.id ?? null : null;
			this.renderSummary();
		});
	}

	getSummary() {
		const item = this.catalog.byId.get(this.mainId);
		const modeName = {
			disabled: _('Proxy disabled'), custom: _('Custom routing'),
			global: _('Global'), bypass_mainland_china: _('Bypass mainland China')
		}[this.mode] || _('Unknown');
		if (this.mode === 'custom')
			return { modeName, heading: _('Routing rules choose the outbound node.') };
		if (this.mainId === 'urltest') {
			const active = this.catalog.byId.get(this.automatic);
			const method = this.smart ? _('Smart node selection') : _('URLTest');
			const message = this.mode === 'disabled' ? _('Automatic selection is saved.') : this.automatic === undefined
				? _('Looking up the active node…') : (active ? _('Automatically selected node') : _('Active node unavailable'));
			return { modeName, heading: active?.label || method, message: active ? method + ' · ' + message : message, item: active };
		}
		if (item)
			return { modeName, heading: item.label, message: _('Configured main node'), item };
		return { modeName, heading: this.mainId === 'nil' ? _('No main node selected') : _('Configured node is unavailable') };
	}

	renderSummary() {
		const summary = this.getSummary();
		const id = summary.item?.id;
		this.summaryDelay = id ? this.latencyLabel(id) : null;
		dom.content(this.summary, [
			E('div', { class: 'sbp-node-summary-text' }, [
				summary.message ? E('span', { class: 'sbp-meta' }, [ summary.message ]) : null,
				E('strong', { class: 'sbp-node-summary-name' }, [ summary.heading ]),
				E('div', { class: 'sbp-meta sbp-node-summary-meta' }, [
					summary.item ? E('span', {}, [ summary.item.source.title ]) : null,
					this.summaryDelay,
					E('span', {}, [ summary.modeName ])
				].filter(Boolean))
			].filter(Boolean)),
			id ? nodeButton(_('Locate node'), () => this.locateNode(id)) : null
		].filter(Boolean));
		this.summaryId = id;
	}

	selectSource(id, save = true) {
		this.sourceId = id;
		this.source.value = id;
		if (save)
			session.setLocalData(SOURCE_SESSION_KEY, id);
		this.page = 0;
		this.renderList();
	}

	locateNode(id) {
		const item = this.catalog.byId.get(id);
		if (!item)
			return;
		this.search.value = '';
		this.selectSource(item.source.id);
		this.page = Math.floor(this.visibleItems.findIndex(row => row.id === id) / NODE_PAGE_SIZE);
		this.renderList();
		this.rows.get(id)?.details.focus();
	}

	sortItems(items) {
		const order = this.order.value;
		if (order === 'config')
			return items;
		const delay = item => this.probes.get(item.id)?.latency_ms ?? Infinity;
		return items.slice().sort((a, b) => {
			switch (order) {
			case 'delay': return delay(a) - delay(b) || L.naturalCompare(a.label, b.label);
			case 'type':
			case 'address':
			case 'port': return L.naturalCompare(a.node[order] || '', b.node[order] || '') || L.naturalCompare(a.label, b.label);
			case 'name-desc': return L.naturalCompare(b.label, a.label);
			default: return L.naturalCompare(a.label, b.label);
			}
		});
	}

	renderList() {
		const source = this.catalog.sources.get(this.sourceId);
		this.visibleItems = this.sortItems(filterNodeList(source, this.search.value));
		const size = this.visibleItems.length;
		const pages = Math.max(1, Math.ceil(size / NODE_PAGE_SIZE));
		this.page = Math.min(this.page, pages - 1);
		const offset = this.page * NODE_PAGE_SIZE;
		const focused = document.activeElement;
		const focusedId = focused?.closest('.sbp-node-row')?.dataset.sid;
		const controls = this.rows.get(focusedId);
		const focusKey = controls && Object.keys(controls).find(key => controls[key] === focused);
		this.rows.clear();
		dom.content(this.items, this.visibleItems.slice(offset, offset + NODE_PAGE_SIZE).map(item => this.renderRow(item)));
		this.items.hidden = !size;
		this.results.textContent = !size ? (source.nodes.length ? _('No matching nodes') : _('No nodes in this source')) :
			(this.search.value.trim() ? _('%d matching nodes').format(size) : '');
		this.manualActions.hidden = this.sourceId !== MANUAL_SOURCE || this.readonly;
		const nav = (label, increment, disabled) => nodeButton(label, () => {
			this.page += increment;
			this.renderList();
			this.pagination.querySelector('button:not(:disabled)')?.focus();
		}, null, { disabled: disabled || null });
		dom.content(this.pagination, pages > 1 ? [
			nav(_('Previous page'), -1, this.page === 0),
			E('span', { class: 'sbp-meta' }, [ _('%d–%d of %d').format(offset + 1, Math.min(offset + NODE_PAGE_SIZE, size), size) ]),
			nav(_('Next page'), 1, this.page + 1 === pages)
		] : []);
		this.pagination.hidden = pages === 1;
		this.syncControls();
		if (focusKey)
			this.rows.get(focusedId)?.[focusKey]?.focus({ preventScroll: true });
	}

	latencyLabel(id) {
		const label = E('span', { class: 'sbp-node-latency sbp-status' });
		this.paintLatency(label, id);
		return label;
	}

	paintLatency(label, id) {
		const state = this.probes.get(id);
		const tooltip = getNodeLatencyStatusText(state);
		label.dataset.state = state?.state || 'untested';
		label.textContent = state?.state === 'error' ? _('Test failed') : tooltip;
		label.title = tooltip;
		label.setAttribute('aria-label', tooltip);
	}

	renderRow(item) {
		const { id, label, node } = item;
		const isMain = id === this.mainId && this.mode !== 'custom';
		const details = nodeButton(E('span', { class: 'sbp-node-title' }, [ label ]),
			ev => this.openDetails(item, ev.currentTarget), null,
			{ class: 'sbp-node-name', title: label, 'aria-haspopup': 'dialog' });
		details.appendChild(E('span', { class: 'sbp-meta' }, [
			formatNodeProtocol(node.type) + (item.duplicate ? ' · ' + id : '')
		]));
		const test = nodeButton(_('Test'), () => {
			if (!this.busy && !this.updateTicket && !this.catalogStale)
				return this.probes.test([id], label);
		}, null, { 'aria-label': _('Test %s').format(label), 'aria-describedby': 'sbp-node-probe-status' });
		const switchNode = this.readonly || this.mode === 'custom' || isMain ? null :
			nodeButton(this.mode === 'disabled' ? _('Select') : _('Switch node'), () => this.applyNode(item), 'action',
				{ 'aria-label': _('Set %s as main node').format(label) });
		const delay = this.latencyLabel(id);
		this.rows.set(id, { details, test, delay, switchNode });
		return E('li', { class: 'sbp-node-row', 'data-sid': id, 'data-selected': isMain ? '' : null }, [
			E('div', { class: 'sbp-node-identity' }, [ details ]),
			delay,
			E('div', { class: 'sbp-actions sbp-node-row-actions' }, [test,
				switchNode || (isMain ? E('span', { class: 'sbp-node-chosen' }, [ _('Selected') ]) : null)].filter(Boolean))
		]);
	}

	updateProbe(job, id, complete) {
		if (id) {
			const row = this.rows.get(id);
			if (row)
				this.paintLatency(row.delay, id);
			if (this.summaryId === id && this.summaryDelay)
				this.paintLatency(this.summaryDelay, id);
		} else {
			for (const [sid, row] of this.rows)
				this.paintLatency(row.delay, sid);
			if (this.summaryDelay)
				this.paintLatency(this.summaryDelay, this.summaryId);
		}
		if (!id || complete)
			this.syncControls();
		if (complete && this.order.value === 'delay')
			this.renderList();
		window.cancelAnimationFrame(this.probeFrame);
		this.probeFrame = window.requestAnimationFrame(() => {
			const message = complete ? (job.error ? getNodeLatencyErrorText(job.error) :
				(job.total === 1 ? '' : job.failures ? _('%s: %d of %d tests returned a delay.').format(job.scope, job.total - job.failures, job.total) :
					_('%s: %d tests completed.').format(job.scope, job.total))) : job.batchSize ?
				_('Testing %s: %d of %d completed, up to %d per batch.').format(job.scope, job.done, job.total, job.batchSize) :
				_('Preparing tests for %s…').format(job.scope);
			this.probeStatus.textContent = message;
		});
	}

	syncControls() {
		const testing = !!this.probes.active;
		const blocked = this.busy || !!this.updateTicket || testing || this.catalogStale;
		if (this.footer)
			this.footer.inert = blocked;
		for (const button of this.detailActions || [])
			button.disabled = blocked || this.editorLoading;
		const query = this.search.value.trim();
		this.batch.textContent = this.visibleItems.length && query ? _('Test %d matches').format(this.visibleItems.length) : _('Test current list');
		this.batch.disabled = blocked || !this.visibleItems.length;
		this.batch.title = this.batch.disabled ? (testing ? _('Testing') : this.busy || this.updateTicket || this.catalogStale ? _('Configuration operation in progress') : _('No nodes to test')) : '';
		for (const row of this.rows.values()) {
			row.test.setAttribute('aria-disabled', String(blocked));
			if (row.switchNode)
				row.switchNode.disabled = blocked || this.settingsDirty;
		}
		this.addButton.disabled = this.importButton.disabled = blocked;
		if (this.settingsDraft)
			for (const field of this.settingsInputBlocks)
				field.inert = this.busy || !!this.updateTicket || this.catalogStale;
		this.updateButton.disabled = this.readonly || this.busy || testing || this.settingsDirty || this.catalogStale ||
			(!this.updateTicket && (this.pending !== false || !this.urls.length));
		this.removeSubscriptions.disabled = this.readonly || blocked || this.settingsDirty || !this.importedNodes.length;
		this.draftNotice.textContent = this.settingsDirty ? _('Save or reset subscription settings before switching nodes.') : '';
		this.manageButton.disabled = this.busy && !this.updateTicket;
		if (!this.busy) {
			const text = this.readonly ? _('Subscription settings are read-only.') :
				this.settingsPendingInput ? _('Add the pending list entry with + or clear the input before saving.') :
				this.settingsDirty ? _('Subscription settings have changed. Use “Save & Apply” below before updating.') :
				this.updateTicket ? _('The subscription update is still being tracked. Check its status before starting another.') :
				this.pending == null ? _('Could not verify pending changes. Reload before updating subscriptions.') :
				this.pending ? _('SBProxy changes are saved. Use “Save & Apply” below before updating.') :
				testing ? _('Wait for node testing to finish before updating subscriptions.') :
				!this.urls.length ? _('No subscription available') : this.updateMessage || '';
			this.settingsStatus.textContent = text;
		}
		this.updateButton.textContent = this.updateTicket ? _('Check subscription update') :
			this.urls.length && !this.settingsDirty ? _('Update %s subscriptions').format(this.urls.length) : _('Update nodes from subscriptions');
	}

	async toggleSettings() {
		this.managing = !this.managing;
		this.settings.hidden = !this.managing;
		this.nodes.hidden = this.managing;
		this.heading.textContent = this.managing ? _('Subscription settings') : _('Node Settings');
		this.manageButton.textContent = this.managing ? _('Back to nodes') : _('Subscription settings');
		this.status.hidden = this.managing;
		this.heading.focus();
	}

	async renderSettings() {
		const config = this.config;
		const draft = createConfigDraft(config, 'sbproxy', 'subscription', uci.get(config, 'subscription'),
			this.readonly, renderSubscriptionSettings);
		const formRoot = await draft.map.render();
		const fields = draft.section.children.map(option =>
			draft.map.findElement('data-field', option.cbid(draft.id))).filter(Boolean);
		const url = draft.map.findElement('data-field', 'cbid.' + config + '.subscription.subscription_url');
		url.classList.add('sbp-node-subscription-urls');
		const list = url.querySelector('.cbi-dynlist');
		if (this.readonly) {
			list?.replaceWith(E('ul', { class: 'sbp-node-saved-urls', 'aria-label': _('Subscription URLs') },
				this.urls.map(value => E('li', {}, [ value ]))));
		} else if (list) {
			const add = list.querySelector('.add-item .cbi-button-add');
			// LuCI handles the list's add action through a delegated click.
			if (add && add.tagName !== 'BUTTON')
				add.replaceWith(E('button', { type: 'button', class: add.className, 'aria-label': _('Add subscription URL') }, [ '+' ]));
			guardSubscriptionTouchRemoval(list);
		}
		const oldDisclosure = this.settingsFields.querySelector('details');
		const advanced = E('details', { class: 'sbp-node-advanced', open: oldDisclosure?.open ? '' : null }, [
			E('summary', {}, [ _('Advanced settings') ]), ...fields.filter(field => field !== url)
		]);
		url.after(this.settingsActions, advanced);
		dom.content(this.settingsFields, [formRoot]);
		this.settingsDraft = draft;
		this.settingsInputBlocks = [url, advanced];
		this.settingsOriginal = formSignature(draft);
		this.settingsDirty = false;
		this.settingsPendingInput = false;
		this.unaddedListError = false;
		const updateDirty = () => {
			if (this.readonly || this.settingsDraft !== draft)
				return;
			this.settingsPendingInput = !!pendingListInput(draft);
			if (!this.settingsPendingInput && this.unaddedListError) {
				this.unaddedListError = false;
				this.settingsError.textContent = '';
			}
			this.settingsDirty = formSignature(draft) !== this.settingsOriginal;
			this.syncControls();
		};
		for (const event of ['input', 'change', 'cbi-dynlist-change', 'cbi-dropdown-change'])
			formRoot.addEventListener(event, () => queueMicrotask(updateDirty));
		this.syncControls();
	}

	async syncPending() {
		const changes = await L.resolveDefault(uci.changes(), null);
		this.pending = changes ? !!changes[this.config]?.length : null;
		return this.pending;
	}

	async withMutation(action, updating = false) {
		if (this.readonly || this.busy || this.probes.active || this.catalogStale || (this.updateTicket && !updating))
			return false;
		this.busy = true;
		this.syncControls();
		try {
			await action();
			return true;
		} finally {
			this.busy = false;
			this.syncControls();
		}
	}

	async persist(write) {
		const config = this.config;
		try {
			write();
			sb.reconcileUrltestNodes(config);
			await uci.save();
		} catch (error) {
			// A failed UCI save may already have staged a subset of its changes.
			// Reload the observed state without touching either form draft.
			uci.unload(config);
			if (await L.resolveDefault(uci.load(config), null))
				this.refreshCatalog();
			await this.syncPending();
			throw error;
		}
		this.pending = true;
		this.status.dataset.state = '';
		this.status.textContent = _('Changes saved. Apply them to take effect.');
		this.refreshCatalog();
		await this.syncPending();
	}

	async saveDraft(draft, options) {
		return this.withMutation(async () => {
			const after = await readConfigDraft(draft);
			const id = draft.id;
			const config = this.config;
			const before = uci.get(config, id);
			if (options?.create && before)
				throw new Error(_('Expecting: %s').format(_('unique UCI identifier')));
			if (!before && !options?.create && id !== 'subscription')
				throw new Error(_('Node no longer exists'));
			await this.persist(() => {
				if (!before)
					uci.add(config, options?.create ? 'node' : 'sbproxy', id);
				writeConfigDraft(config, id, before, after, draft.section.children);
			});
			if (options?.target === 'node') {
				this.probes.forget(id);
				this.renderSummary();
				this.renderList();
			} else {
				await this.renderSettings();
			}
		});
	}

	async saveSettingsDraft() {
		if (this.readonly || this.busy || this.updateTicket || this.probes.active || this.catalogStale)
			return false;
		if (!this.settingsDirty)
			return true;
		try {
			this.unaddedListError = false;
			this.settingsError.textContent = '';
			return await this.saveDraft(this.settingsDraft);
		} catch (error) {
			if (!this.managing)
				this.toggleSettings();
			this.settingsError.textContent = error.message;
			this.unaddedListError = !!error.field;
			if (error.field)
				error.field.focus();
			else
				focusInvalid(this.settingsDraft.map.root, this.settingsError);
			return false;
		}
	}

	async saveAndApply(checked = true) {
		if (await this.saveSettingsDraft())
			this.applyChanges(checked);
	}

	applyChanges(checked) {
		this.busy = true;
		this.syncControls();
		const observer = new MutationObserver(async () => {
			if (document.body.classList.contains('modal-overlay-active'))
				return;
			observer.disconnect();
			await this.syncPending();
			this.busy = false;
			this.syncControls();
		});
		observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
		ui.changes.apply(checked);
	}

	async applyNode(item) {
		if (this.settingsDirty || this.mode === 'custom')
			return;
		if (await this.withMutation(() => this.persist(() => uci.set(this.config, 'config', 'main_node', item.id))))
			this.applyChanges(true);
	}

	reset() {
		return this.withMutation(async () => {
			window.clearTimeout(this.searchTimer);
			this.settingsError.textContent = '';
			this.search.value = '';
			this.order.value = 'config';
			this.page = 0;
			await this.renderSettings();
			this.renderList();
		});
	}

	async updateSubscriptions(ticket) {
		if (!ticket && (this.settingsDirty || (!this.updateTicket && !this.urls.length)))
			return;
		await this.withMutation(async () => {
			this.settingsError.textContent = '';
			this.updateMessage = '';
			this.settingsStatus.dataset.state = '';
			this.status.dataset.state = '';
			const resume = ticket || this.updateTicket;
			try {
				if (!resume && await this.syncPending() !== false)
					return;
				this.settingsStatus.textContent = _('Updating subscriptions…');
				const result = await runSubscriptionUpdate(fs.exec, ms => new Promise(resolve => window.setTimeout(resolve, ms)),
					resume, id => this.setUpdateTicket(id));
				this.setUpdateTicket(null);
				const feedback = subscriptionUpdateFeedback(result);
				if (feedback.error)
					this.settingsError.textContent = _('An error occurred during updating subscriptions: %s.').format(feedback.error);
				const message = feedback.warning || (feedback.error ? '' : _('Subscriptions updated.'));
				this.updateMessage = message;
				this.settingsStatus.dataset.state = feedback.warning ? 'warning' : '';
				this.status.dataset.state = feedback.error ? 'error' : feedback.warning ? 'warning' : '';
				this.status.textContent = this.settingsError.textContent || message;
				if (!feedback.error || feedback.warning) {
					// Refresh the catalog independently from the editor and invalidate old subscription delays.
					uci.unload(this.config);
					if (await L.resolveDefault(uci.load(this.config), null)) {
						for (const { id } of this.importedNodes)
							this.probes.forget(id);
						this.refreshCatalog();
						this.lookupAutomaticNode();
					} else {
						this.catalogStale = true;
						const reload = _('Could not reload the node list. Reload the page to continue.');
						this.settingsError.textContent = [this.settingsError.textContent, reload].filter(Boolean).join(' ');
						this.status.textContent = [this.status.textContent, reload].filter(Boolean).join(' ');
					}
				}
			} catch (error) {
				this.settingsError.textContent = _('An error occurred during updating subscriptions: %s.').format(error.message);
				this.status.dataset.state = 'error';
				this.status.textContent = this.settingsError.textContent;
			}
		}, true);
	}

	setUpdateTicket(id) {
		this.updateTicket = id;
		session.setLocalData(UPDATE_TICKET_KEY, id);
		this.syncControls();
	}

	showDialog(title, content, opener, action) {
		const error = E('p', { class: 'sbp-notice', 'data-state': 'error', role: 'alert', tabindex: '-1' });
		const close = nodeButton(action ? _('Cancel') : _('Close'), () => {
			ui.hideModal();
			opener?.()?.focus();
		}, null, { class: 'btn cbi-button', 'data-modal-cancel': true });
		const submit = action && nodeButton(action.label, async () => {
			submit.disabled = close.disabled = true;
			error.textContent = '';
			try {
				if (await action.run()) {
					ui.hideModal();
					opener?.()?.focus();
				}
			} catch (cause) {
				error.textContent = cause.message;
				if (cause.field)
					cause.field.focus();
				else
					focusInvalid(content, error);
			} finally {
				submit.disabled = close.disabled = false;
			}
		}, action.style || 'action important');
		// LuCI 23.05 uses the first button inside .right for Escape.
		const modal = ui.showModal(null, [
			E('div', { class: 'sbp-page sbp-page--node sbp-node-dialog' }, [content, error,
				E('div', { class: 'right button-row sbp-actions' }, [ close, submit ].filter(Boolean))])
		], 'sbp-node-modal');
		const heading = modal.querySelector('h4');
		heading.id = 'sbp-node-dialog-title';
		heading.textContent = title;
		modal.setAttribute('aria-labelledby', heading.id);
		close.focus();
		return modal;
	}

	rowFocus(id) {
		return this.rows.get(id)?.details || this.source;
	}

	openDetails(item, opener) {
		const { node, source, id } = item;
		const entries = [
			[_('Type'), formatNodeProtocol(node.type)],
			[_('Node source'), source.title],
			[_('Latency'), getNodeLatencyStatusText(this.probes.get(id))],
			node.address ? [_('Address'), node.address] : null,
			node.port ? [_('Port'), node.port] : null,
			[_('UCI identifier'), id]
		].filter(Boolean);
		const actions = [];
		const content = E('div', {}, [E('dl', { class: 'sbp-node-detail' },
			entries.flatMap(([name, value]) => [E('dt', {}, [ name ]), E('dd', {}, [ value ])]))]);
		this.detailActions = actions;
		if (!this.readonly) {
			actions.push(nodeButton(_('Edit'), () => this.openEditor(id, null, () => this.rowFocus(id)), 'edit'));
			if (source.nodes.length > 1)
				actions.push(nodeButton(_('Reorder node'), () => this.reorderNode(item)));
			content.appendChild(E('div', { class: 'sbp-actions' }, actions));
			if (source.id === MANUAL_SOURCE) {
				const remove = nodeButton(_('Delete'), ev => this.confirmRemove(ev.currentTarget, [item]), 'remove');
				actions.push(remove);
				content.appendChild(E('details', { class: 'sbp-node-advanced sbp-node-danger' }, [
					E('summary', {}, [ _('Remove node') ]), remove
				]));
			}
		}
		this.showDialog(item.label, content, () => opener.isConnected ? opener : this.rowFocus(id));
		this.syncControls();
	}

	async openEditor(id, label, opener) {
		if (this.readonly || this.busy || this.updateTicket || this.probes.active || this.editorLoading)
			return;
		const heading = document.querySelector('#modal_overlay .sbp-node-modal > h4');
		this.editorLoading = true;
		this.syncControls();
		heading?.setAttribute('aria-busy', 'true');
		try {
			const adding = label !== null;
			const values = adding ? { label } : uci.get(this.config, id);
			if (!values)
				throw new Error(_('Node no longer exists'));
			const draft = createConfigDraft(this.config, 'node', id, values, false,
				section => renderNodeSettings(section, this.config, this.features, this.mode));
			const body = await draft.map.render();
			if (this.busy || this.updateTicket || this.probes.active || !heading?.isConnected ||
			    !document.body.classList.contains('modal-overlay-active'))
				return;
			this.showDialog(adding ? _('Add a node') : _('Edit node: %s').format(label || values.label || id), body, opener, {
				label: _('Save'), run: () => this.saveDraft(draft, { target: 'node', create: adding })
			});
		} finally {
			heading?.removeAttribute('aria-busy');
			this.editorLoading = false;
			this.syncControls();
		}
	}

	addNode(opener) {
		const id = E('input', { type: 'text', id: 'sbp-node-new-id', autocomplete: 'off', spellcheck: 'false' });
		const unique = value => /^[a-zA-Z0-9_]+$/.test(value) && !uci.get(this.config, value);
		ui.addValidator(id, 'uciname', false, value => unique(value) ||
			_('Expecting: %s').format(_('unique UCI identifier')), 'blur', 'keyup');
		const content = E('div', {}, [
			E('label', { for: id.id }, [ _('UCI identifier') ]), id
		]);
		this.showDialog(_('Add a node'), content, () => opener, {
			label: _('Continue'), run: async () => {
				if (!unique(id.value))
					throw new Error(_('Expecting: %s').format(_('unique UCI identifier')));
				await this.openEditor(id.value, id.value, () => this.addButton);
				return false;
			}
		});
		id.focus();
	}

	importNodes(opener) {
		const textarea = new ui.Textarea('', { rows: 7 });
		const input = textarea.render();
		const textbox = input.matches('textarea') ? input : input.querySelector('textarea');
		textbox?.setAttribute('aria-label', _('Share links'));
		const body = E('div', {}, [
			E('p', {}, [ _('Paste one share link per line.') ]), input
		]);
		this.showDialog(_('Import share links'), body, () => opener, {
			label: _('Import'), run: async () => {
				const links = Array.from(new Set(textarea.getValue().split(/\r?\n/).map(line => line.trim()).filter(Boolean)));
				const subscription = uci.get(this.config, 'subscription') || {};
				const nodes = links.map(link => {
					try { return parseShareLink(link, this.features); }
					catch (e) { return null; }
				}).filter(Boolean);
				if (!nodes.length)
					throw new Error(_('No valid share link found.'));
				return this.withMutation(async () => {
					await this.persist(() => {
						for (const node of nodes) {
							if (node.tls === '1' && subscription.allow_insecure === '1')
								node.tls_insecure = '1';
							if (['vless', 'vmess'].includes(node.type) && subscription.packet_encoding != null)
								node.packet_encoding = subscription.packet_encoding;
							const id = uci.add(this.config, 'node');
							for (const [key, value] of Object.entries(node))
								uci.set(this.config, id, key, value);
						}
					});
					this.status.textContent = _('Successfully imported %s nodes of total %s.').format(nodes.length, links.length) + ' ' +
						_('Changes saved. Apply them to take effect.');
				});
			}
		});
		textbox?.focus();
	}

	reorderNode(item) {
		const rows = item.source.nodes;
		const from = rows.indexOf(item);
		const position = E('input', { type: 'number', id: 'sbp-node-order-position', min: 1, max: rows.length, value: from + 1 });
		const content = E('div', {}, [
			E('label', { for: position.id }, [ _('Position in this source (1–%d)').format(rows.length) ]), position
		]);
		this.showDialog(_('Reorder node'), content, () => this.rowFocus(item.id), {
			label: _('Save'), run: () => {
				const to = position.valueAsNumber - 1;
				if (!Number.isInteger(to) || to < 0 || to >= rows.length)
					throw new Error(_('Enter a position from 1 to %d.').format(rows.length));
				if (from === to)
					return true;
				return this.withMutation(() => this.persist(() => {
					if (!uci.move(this.config, item.id, rows[to].id, to > from))
						throw new Error(_('Node no longer exists'));
					this.order.value = 'config';
					this.page = Math.floor(to / NODE_PAGE_SIZE);
				}));
			}
		});
		position.focus();
	}

	confirmRemove(opener, items, all = false) {
		if (!items.length || this.readonly || this.busy || this.updateTicket || this.probes.active)
			return;
		const ids = items.map(item => item.id);
		const affectsMain = ids.includes(this.mainId);
		const content = E('div', {}, [
			E('p', {}, [all ? _('Remove %d nodes from all subscriptions?').format(ids.length) : _('Remove %s?').format(items[0].label)]),
			all ? E('p', {}, [ _('Subscription URLs and manual nodes are kept.') ]) : null,
			affectsMain ? E('p', {}, [all ? _('This clears the configured main node.') : _('The configured main node will change to an available node or be cleared.')]) : null,
			E('p', {}, [ _('Node groups and routing rules that use these nodes may be affected. Changes take effect when applied.') ])
		].filter(Boolean));
		this.showDialog(all ? _('Remove subscription nodes') : _('Remove node'), content,
			() => all ? opener : this.rowFocus(ids[0]), {
				label: _('Delete'), style: 'remove', run: () => this.withMutation(() => this.persist(() => {
					for (const id of ids) {
						uci.remove(this.config, id);
						this.probes.forget(id);
					}
					if (all && affectsMain)
						uci.set(this.config, 'config', 'main_node', 'nil');
				}))
			});
	}
}

function formatNodeProtocol(type) {
	return {
		direct: _('Direct'), anytls: 'AnyTLS', http: 'HTTP', hysteria: 'Hysteria',
		hysteria2: 'Hysteria2', shadowsocks: 'Shadowsocks', shadowtls: 'ShadowTLS',
		socks: 'SOCKS', ssh: 'SSH', trojan: 'Trojan', tuic: 'TUIC', wireguard: 'WireGuard',
		vless: 'VLESS', vmess: 'VMess'
	}[type] || type || _('Unknown');
}

return view.extend({
	load() {
		return Promise.all([
			uci.load('sbproxy'), sb.getBuiltinFeatures(), L.resolveDefault(callWriteAccess('uci', 'sbproxy', 'write'), false),
			L.resolveDefault(uci.changes(), null)
		]);
	},

	render([config, features, writable, changes]) {
		sbpUI.loadStyles('view/sbproxy/node');
		this.page = new NodePage(config, features, !writable || L.hasViewPermission() === false,
			changes ? !!changes[config]?.length : null);
		return this.page.render();
	},

	addFooter() {
		const footer = this.super('addFooter', []);
		this.page.footer = footer.querySelector('.cbi-page-actions');
		this.page.footer?.classList.add('sbp-page--node', 'sbp-node-footer');
		this.page.syncControls();
		return footer;
	},

	handleSave() { return this.page.saveSettingsDraft(); },
	handleSaveApply(ev, mode) { return this.page.saveAndApply(mode == '0'); },
	handleReset() { return this.page.reset(); }
});

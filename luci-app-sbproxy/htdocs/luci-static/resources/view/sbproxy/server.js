/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2022-2025 ImmortalWrt.org
 */

'use strict';
'require form';
'require rpc';
'require uci';
'require ui';
'require view';

'require sbproxy as sb';
'require sbproxy.settings as settings';
'require sbproxy-ui as sbpUI';
'require tools.widgets as widgets';

const CBIGenValue = form.Value.extend({
	__name__: 'CBI.GenValue',

	renderWidget(/* ... */) {
		let node = form.Value.prototype.renderWidget.apply(this, arguments);
		if (this.map.readonly || this.readonly)
			return node;

		if (!this.password)
			node.classList.add('control-group');

		(node.querySelector('.control-group') || node).appendChild(E('button', {
			class: 'cbi-button cbi-button-add',
			title: _('Generate'),
			click: ui.createHandlerFn(this, handleGenKey, this.sbp_options || this.option)
		}, [ _('Generate') ]));

		return node;
	}
});

function serverName(label) {
	if (Array.from(label).length <= 20)
		return E('span', {}, [label]);

	return E('details', { class: 'sbp-server-name' }, [
		E('summary', {}, [label])
	]);
}

function arrangeServer(root, open, showName) {
	if (showName) {
		const label = root.querySelector('[data-name="label"] input').value;
		root.prepend(E('div', { class: 'sbp-server-modal-name' }, [serverName(label)]));
	}

	const pane = root.querySelector('[data-tab-title][data-tab="tls"]');
	settings.groupFields(pane, 'tls', _('Advanced TLS settings'), [
		'tls_alpn', 'tls_min_version', 'tls_max_version', 'tls_cipher_suites',
		'tls_curve_preferences', 'tls_handshake_timeout', 'tls_ech_key', 'tls_ech_config'
	], open);
}

function handleGenKey(option) {
	let section_id = this.section.section;
	let type = this.section.getOption('type')?.formvalue(section_id);
	let widget = L.bind((option) => {
		return this.map.findElement('id', 'widget.' + this.cbid(section_id).replace(/\.[^\.]+$/, '.') + option);
	}, this);

	const callSingBoxGenerator = rpc.declare({
		object: 'luci.sbproxy',
		method: 'singbox_generator',
		params: ['type', 'params'],
		expect: { '': {} }
	});

	if (typeof option === 'object') {
		return callSingBoxGenerator(option.type, option.params).then((res) => {
			if (res.result)
				option.callback.call(this, res.result).forEach(([k, v]) => {
					widget(k).value = v ?? '';
				});
			else
				ui.addNotification(null, E('p', _('Failed to generate %s, error: %s.').format(type, res.error)));
		});
	} else {
		let password, required_method;

		if (option === 'uuid')
			required_method = 'uuid';
		else if (type === 'shadowsocks')
			required_method = this.section.getOption('shadowsocks_encrypt_method')?.formvalue(section_id);

		switch (required_method) {
			case 'none':
				password = '';
				break;
			case 'uuid':
				password = sb.generateRand('uuid');
				break;
			default:
				password = sb.generateRand('hex', 16);
				break;
		}
		/* AEAD */
		((length) => {
			if (length && length > 0)
				password = sb.generateRand('base64', length);
		})(sb.shadowsocks_encrypt_length[required_method]);

		return widget(option).value = password;
	}
}

return view.extend({
	load() {
		return Promise.all([
			uci.load('sbproxy'),
			sb.getBuiltinFeatures()
		]);
	},

	render(data) {
		sbpUI.loadStyles('sbproxy/settings');
		let m, s, o;
		let features = data[1];

		m = new form.Map('sbproxy', _('Server Settings'));
		settings.addStatus(m, 'sing-box-s', features.version);

		s = m.section(form.NamedSection, 'server', 'sbproxy');
		o = s.option(form.Flag, 'enabled', _('Enable server'));
		o.rmempty = false;

		s = m.section(form.GridSection, 'server');
		s.addremove = true;
		s.rowcolors = true;
		s.sortable = true;
		s.nodescriptions = true;
		s.modaltitle = id => m.addedSection === id ? _('Add a server') : _('Edit server');
		s.sectiontitle = L.bind(sb.loadDefaultLabel, this, data[0]);
		s.renderSectionAdd = L.bind(sb.renderSectionAdd, this, s);
		s.tab('general', _('General Settings'));
		s.tab('tls', _('TLS'));
		s.tab('transport', _('Transport'));
		s.tab('advanced', _('Advanced Settings'));

		o = s.taboption('general', form.Value, 'label', _('Label'));
		o.load = L.bind(sb.loadDefaultLabel, this, data[0]);
		o.validate = L.bind(sb.validateUniqueValue, this, data[0], 'server', 'label');
		o.rmempty = false;
		o.modalonly = true;

		o = s.taboption('general', form.Flag, 'enabled', _('Enable'));
		o.default = o.enabled;
		o.rmempty = false;
		o.editable = true;

		o = s.taboption('general', form.ListValue, 'type', _('Protocol'));
		o.value('anytls', _('AnyTLS'));
		o.value('http', _('HTTP'));
		if (features.with_quic) {
			o.value('hysteria', _('Hysteria'));
			o.value('hysteria2', _('Hysteria2'));
			o.value('naive', _('NaïveProxy'));
		}
		o.value('mixed', _('Mixed'));
		o.value('shadowsocks', _('Shadowsocks'));
		o.value('socks', _('SOCKS'));
		o.value('trojan', _('Trojan'));
		if (features.with_quic)
			o.value('tuic', _('TUIC'));
		o.value('vless', _('VLESS'));
		o.value('vmess', _('VMess'));
		o.rmempty = false;
		o.load = function(sectionId) {
			if (this.map.parent)
				settings.keepChoice(this, uci.get(data[0], sectionId, 'type'), _('Unavailable protocol: %s'));
			return this.super('load', [ sectionId ]);
		};
		o.textvalue = function(sectionId) {
			return E('span', {}, [settings.choiceLabel(this, sectionId)]);
		};

		o = s.taboption('general', form.Value, 'address', _('Listen address'));
		o.placeholder = '::';
		o.datatype = 'ipaddr';
		o.modalonly = true;

		o = s.option(form.DummyValue, '_listen_endpoint', _('Listening endpoint'));
		o.modalonly = false;
		o.textvalue = sectionId => {
			const address = uci.get(data[0], sectionId, 'address') || '::';
			const port = uci.get(data[0], sectionId, 'port');
			const host = address.includes(':') ? '[' + address + ']' : address;
			return E('span', {}, port ? [host, E('wbr'), ':' + port] : [host]);
		};

		o = s.taboption('general', form.Value, 'port', _('Listen port'),
			_('The port must be unique.'));
		o.datatype = 'port';
		o.validate = L.bind(sb.validateUniqueValue, this, data[0], 'server', 'port');
		o.modalonly = true;

		o = s.taboption('general', form.Flag, 'firewall', _('Firewall'),
			_('Allow access from the Internet.'));
		o.modalonly = true;

		o = s.taboption('general', form.Value, 'username', _('Username'));
		o.depends('type', 'http');
		o.depends('type', 'mixed');
		o.depends('type', 'naive');
		o.depends('type', 'socks');
		o.modalonly = true;

		o = s.taboption('general', CBIGenValue, 'password', _('Password'));
		o.password = true;
		o.depends('type', 'anytls');
		o.depends({'type': /^(http|mixed|naive|socks)$/, 'username': /[\s\S]/});
		o.depends('type', 'hysteria2');
		o.depends('type', 'shadowsocks');
		o.depends('type', 'trojan');
		o.depends('type', 'tuic');
		o.validate = function(section_id, value) {
			if (section_id) {
				let type = this.section.formvalue(section_id, 'type');
				let required_type = [ 'anytls', 'http', 'mixed', 'naive', 'socks', 'shadowsocks', 'trojan' ];

				if (required_type.includes(type)) {
					if (type === 'shadowsocks') {
						let encmode = this.section.formvalue(section_id, 'shadowsocks_encrypt_method');
						if (encmode === 'none')
							return true;
						else if (encmode === '2022-blake3-aes-128-gcm')
							return sb.validateBase64Key(24, section_id, value);
						else if (['2022-blake3-aes-256-gcm', '2022-blake3-chacha20-poly1305'].includes(encmode))
							return sb.validateBase64Key(44, section_id, value);
					}

					if (!value)
						return _('Expecting: %s').format(_('non-empty value'));
				}
			}

			return true;
		}
		o.modalonly = true;

		/* AnyTLS config */
		o = s.taboption('advanced', form.DynamicList, 'anytls_padding_scheme', _('Padding scheme'),
			_('AnyTLS padding scheme in array.'));
		o.depends('type', 'anytls');
		o.modalonly = true;

		/* Hysteria (2) config start */
		o = s.taboption('general', form.Value, 'hysteria_down_mbps', _('Max download speed'),
			_('Max download speed in Mbps.'));
		o.datatype = 'uinteger';
		o.depends('type', 'hysteria');
		o.depends('type', 'hysteria2');
		o.validate = function(section_id, value) {
			return !section_id || this.section.formvalue(section_id, 'enabled') === '0' || this.section.formvalue(section_id, 'type') !== 'hysteria' || Number(value) > 0
				? true : _('Hysteria v1 requires a positive upload and download bandwidth.');
		};
		o.modalonly = true;

		o = s.taboption('general', form.Value, 'hysteria_up_mbps', _('Max upload speed'),
			_('Max upload speed in Mbps.'));
		o.datatype = 'uinteger';
		o.depends('type', 'hysteria');
		o.depends('type', 'hysteria2');
		o.validate = function(section_id, value) {
			return !section_id || this.section.formvalue(section_id, 'enabled') === '0' || this.section.formvalue(section_id, 'type') !== 'hysteria' || Number(value) > 0
				? true : _('Hysteria v1 requires a positive upload and download bandwidth.');
		};
		o.modalonly = true;

		o = s.taboption('general', form.ListValue, 'hysteria_auth_type', _('Authentication type'));
		o.value('', _('Disable'));
		o.value('base64', _('Base64'));
		o.value('string', _('String'));
		o.depends('type', 'hysteria');
		o.modalonly = true;

		o = s.taboption('general', form.Value, 'hysteria_auth_payload', _('Authentication payload'));
		o.password = true;
		o.depends({'type': 'hysteria', 'hysteria_auth_type': /[\s\S]/});
		o.rmempty = false;
		o.modalonly = true;

		o = s.taboption('general', form.ListValue, 'hysteria_obfs_type', _('Obfuscate type'));
		o.value('', _('Disable'));
		o.value('salamander', _('Salamander'));
		o.value('gecko', _('Gecko'));
		o.depends('type', 'hysteria2');
		o.modalonly = true;

		o = s.taboption('general', form.Value, 'hysteria_gecko_min_packet_size', _('Gecko minimum packet size'));
		o.datatype = 'range(1,65535)';
		o.depends({'type': 'hysteria2', 'hysteria_obfs_type': 'gecko'});
		o.modalonly = true;

		o = s.taboption('general', form.Value, 'hysteria_gecko_max_packet_size', _('Gecko maximum packet size'));
		o.datatype = 'range(1,65535)';
		o.depends({'type': 'hysteria2', 'hysteria_obfs_type': 'gecko'});
		o.validate = function(section_id, value) {
			const minimum = Number(this.section.formvalue(section_id, 'hysteria_gecko_min_packet_size'));
			return !section_id || !minimum || Number(value) >= minimum ? true :
				_('The maximum packet size must not be smaller than the minimum packet size.');
		};
		o.modalonly = true;

		o = s.taboption('advanced', form.ListValue, 'hysteria_bbr_profile', _('Hysteria2 BBR profile'));
		o.value('', _('Default'));
		o.value('standard', _('Standard'));
		o.value('conservative', _('Conservative'));
		o.value('aggressive', _('Aggressive'));
		o.depends('type', 'hysteria2');
		o.modalonly = true;

		o = s.taboption('general', CBIGenValue, 'hysteria_obfs_password', _('Obfuscate password'));
		o.password = true;
		o.depends('type', 'hysteria');
		o.depends({'type': 'hysteria2', 'hysteria_obfs_type': /[\s\S]/});
		o.modalonly = true;

		o = s.taboption('advanced', form.Value, 'hysteria_stream_receive_window', _('QUIC stream receive window'),
			_('The QUIC stream-level flow control window for receiving data.'));
		o.datatype = 'uinteger';
		o.default = '67108864';
		o.depends('type', 'hysteria');
		o.depends('type', 'hysteria2');
		o.modalonly = true;

		o = s.taboption('advanced', form.Value, 'hysteria_connection_receive_window', _('QUIC connection receive window'),
			_('The QUIC connection-level flow control window for receiving data.'));
		o.datatype = 'uinteger';
		o.default = '15728640';
		o.depends('type', 'hysteria');
		o.depends('type', 'hysteria2');
		o.modalonly = true;

		o = s.taboption('advanced', form.Value, 'hysteria_max_concurrent_streams', _('QUIC maximum concurrent bidirectional streams'),
			_('The maximum number of QUIC concurrent bidirectional streams that a peer is allowed to open.'));
		o.datatype = 'uinteger';
		o.default = '1024';
		o.depends('type', 'hysteria');
		o.depends('type', 'hysteria2');
		o.modalonly = true;

		o = s.taboption('advanced', form.Flag, 'hysteria_disable_path_mtu_discovery', _('Disable path MTU discovery'),
			_('Disables Path MTU Discovery (RFC 8899). Packets will then be at most 1252 (IPv4) / 1232 (IPv6) bytes in size.'));
		o.depends('type', 'hysteria');
		o.depends('type', 'hysteria2');
		o.modalonly = true;

		o = s.taboption('advanced', form.Flag, 'hysteria_ignore_client_bandwidth', _('Ignore client bandwidth'),
			_('Tell the client to use the BBR flow control algorithm instead of Hysteria CC.'));
		o.depends({'type': 'hysteria2', 'hysteria_down_mbps': '', 'hysteria_up_mbps': ''});
		o.modalonly = true;

		o = s.taboption('general', form.Value, 'hysteria_masquerade', _('Masquerade'),
			_('HTTP/3 server behavior when authentication fails.<br/>A 404 page will be returned if empty.'));
		o.depends('type', 'hysteria2');
		o.modalonly = true;
		/* Hysteria (2) config end */

		/* Shadowsocks config */
		o = s.taboption('general', form.ListValue, 'shadowsocks_encrypt_method', _('Encrypt method'));
		for (let i of sb.shadowsocks_encrypt_methods)
			o.value(i);
		o.default = 'aes-128-gcm';
		o.depends('type', 'shadowsocks');
		o.modalonly = true;

		/* TUIC config start */
		o = s.taboption('general', CBIGenValue, 'uuid', _('UUID'));
		o.password = true;
		o.depends('type', 'tuic');
		o.depends('type', 'vless');
		o.depends('type', 'vmess');
		o.validate = sb.validateUUID;
		o.modalonly = true;

		o = s.taboption('advanced', form.ListValue, 'tuic_congestion_control', _('Congestion control algorithm'),
			_('QUIC congestion control algorithm.'));
		o.value('cubic');
		o.value('new_reno');
		o.value('bbr');
		o.default = 'cubic';
		o.depends('type', 'tuic');
		o.modalonly = true;

		o = s.taboption('advanced', form.Value, 'tuic_auth_timeout', _('Auth timeout'),
			_('How long the server should wait for the client to send the authentication command (in seconds).'));
		o.datatype = 'uinteger';
		o.default = '3';
		o.depends('type', 'tuic');
		o.modalonly = true;

		o = s.taboption('advanced', form.Flag, 'tuic_enable_zero_rtt', _('Enable 0-RTT handshake'),
			_('Enable 0-RTT QUIC connection handshake on the client side. This is not impacting much on the performance, as the protocol is fully multiplexed.<br/>' +
				'Disabling this is highly recommended, as it is vulnerable to replay attacks.'));
		o.depends('type', 'tuic');
		o.modalonly = true;

		o = s.taboption('advanced', form.Value, 'tuic_heartbeat', _('Heartbeat interval'),
			_('Interval for sending heartbeat packets for keeping the connection alive (in seconds).'));
		o.datatype = 'uinteger';
		o.default = '10';
		o.depends('type', 'tuic');
		o.modalonly = true;
		/* TUIC config end */

		/* VLESS / VMess config start */
		o = s.taboption('general', form.ListValue, 'vless_flow', _('Flow'));
		o.value('', _('None'));
		o.value('xtls-rprx-vision');
		o.depends('type', 'vless');
		o.modalonly = true;

		o = s.taboption('advanced', form.Value, 'vmess_alterid', _('Alter ID'),
			_('Legacy protocol support (VMess MD5 Authentication) is provided for compatibility purposes only, use of alterId > 1 is not recommended.'));
		o.datatype = 'uinteger';
		o.depends('type', 'vmess');
		o.modalonly = true;
		/* VMess config end */

		/* Transport config start */
		o = s.taboption('transport', form.ListValue, 'transport', _('Transport'),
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

			let tls_element = this.map.findElement('id', 'cbid.sbproxy.%s.tls'.format(section_id)).firstElementChild;
			if ((value === 'http' && tls_element.checked) || (value === 'grpc' && !features.with_grpc))
				this.map.findElement('id', 'cbid.sbproxy.%s.http_idle_timeout'.format(section_id)).nextElementSibling.innerHTML =
					_('Specifies the time (in seconds) until idle clients should be closed with a GOAWAY frame. PING frames are not considered as activity.');
			else if (value === 'grpc' && features.with_grpc)
				this.map.findElement('id', 'cbid.sbproxy.%s.http_idle_timeout'.format(section_id)).nextElementSibling.innerHTML =
					_('If the transport doesn\'t see any activity after a duration of this time (in seconds), it pings the client to check if the connection is still active.');
		}
		o.modalonly = true;

		/* gRPC config start */
		o = s.taboption('transport', form.Value, 'grpc_servicename', _('gRPC service name'));
		o.depends('transport', 'grpc');
		o.modalonly = true;

		/* gRPC config end */

		/* HTTP(Upgrade) config start */
		o = s.taboption('transport', form.DynamicList, 'http_host', _('Host'));
		o.datatype = 'hostname';
		o.depends('transport', 'http');
		o.modalonly = true;

		o = s.taboption('transport', form.Value, 'httpupgrade_host', _('Host'));
		o.datatype = 'hostname';
		o.depends('transport', 'httpupgrade');
		o.modalonly = true;

		o = s.taboption('transport', form.Value, 'http_path', _('Path'));
		o.depends('transport', 'http');
		o.depends('transport', 'httpupgrade');
		o.modalonly = true;

		o = s.taboption('transport', form.Value, 'http_method', _('Method'));
		o.depends('transport', 'http');
		o.modalonly = true;

		o = s.taboption('transport', form.Value, 'http_idle_timeout', _('Idle timeout'),
			_('Specifies the time (in seconds) until idle clients should be closed with a GOAWAY frame. PING frames are not considered as activity.'));
		o.datatype = 'uinteger';
		o.depends('transport', 'grpc');
		o.depends({'transport': 'http', 'tls': '1'});
		o.modalonly = true;

		if (features.with_grpc) {
			o = s.taboption('transport', form.Value, 'http_ping_timeout', _('Ping timeout'),
				_('The timeout (in seconds) that after performing a keepalive check, the client will wait for activity. If no activity is detected, the connection will be closed.'));
			o.datatype = 'uinteger';
			o.depends('transport', 'grpc');
			o.modalonly = true;
		}
		/* HTTP config end */

		/* WebSocket config start */
		o = s.taboption('transport', form.Value, 'ws_host', _('Host'));
		o.depends('transport', 'ws');
		o.modalonly = true;

		o = s.taboption('transport', form.Value, 'ws_path', _('Path'));
		o.depends('transport', 'ws');
		o.modalonly = true;

		o = s.taboption('transport', form.Value, 'websocket_early_data', _('Early data'),
			_('Allowed payload size is in the request.'));
		o.datatype = 'uinteger';
		o.value('2048');
		o.depends('transport', 'ws');
		o.modalonly = true;

		o = s.taboption('transport', form.Value, 'websocket_early_data_header', _('Early data header name'),
			_('Early data is sent in path instead of header by default.') +
			'<br/>' +
			_('To be compatible with Xray-core, set this to <code>Sec-WebSocket-Protocol</code>.'));
		o.value('Sec-WebSocket-Protocol');
		o.depends('transport', 'ws');
		o.modalonly = true;
		/* WebSocket config end */

		/* Transport config end */

		/* Mux config start */
		o = s.taboption('transport', form.Flag, 'multiplex', _('Multiplex'));
		o.depends('type', 'shadowsocks');
		o.depends('type', 'trojan');
		o.depends('type', 'vless');
		o.depends('type', 'vmess');
		o.modalonly = true;

		o = s.taboption('transport', form.Flag, 'multiplex_padding', _('Enable padding'));
		o.depends('multiplex', '1');
		o.modalonly = true;

		if (features.sbp_has_tcp_brutal) {
			o = s.taboption('transport', form.Flag, 'multiplex_brutal', _('Enable TCP Brutal'),
				_('Enable TCP Brutal congestion control algorithm.'));
			o.depends('multiplex', '1');
			o.modalonly = true;

			o = s.taboption('transport', form.Value, 'multiplex_brutal_down', _('Download bandwidth'),
				_('Download bandwidth in Mbps.'));
			o.datatype = 'uinteger';
			o.depends('multiplex_brutal', '1');
			o.modalonly = true;

			o = s.taboption('transport', form.Value, 'multiplex_brutal_up', _('Upload bandwidth'),
				_('Upload bandwidth in Mbps.'));
			o.datatype = 'uinteger';
			o.depends('multiplex_brutal', '1');
			o.modalonly = true;
		}
		/* Mux config end */

		/* TLS config start */
		o = s.taboption('tls', form.Flag, 'tls', _('TLS'));
		o.depends('type', 'anytls');
		o.depends('type', 'http');
		o.depends('type', 'hysteria');
		o.depends('type', 'hysteria2');
		o.depends('type', 'naive');
		o.depends('type', 'trojan');
		o.depends('type', 'tuic');
		o.depends('type', 'vless');
		o.depends('type', 'vmess');
		o.rmempty = false;
		o.validate = function(section_id, value) {
			if (section_id) {
				let type = this.map.lookupOption('type', section_id)[0].formvalue(section_id);
				let transport_options = this.map.lookupOption('transport', section_id);
				let transport = transport_options?.[0]?.formvalue(section_id);
				let tls = this.map.findElement('id', 'cbid.sbproxy.%s.tls'.format(section_id)).firstElementChild;

				const network = this.map.lookupOption('network', section_id)?.[0]?.formvalue(section_id);
				if (['hysteria', 'hysteria2', 'tuic'].includes(type) ||
				    (type === 'naive' && network !== 'tcp') || transport === 'quic') {
					tls.checked = true;
					tls.disabled = true;
				} else {
					tls.disabled = this.map.readonly;
				}
			}

			return true;
		}
		o.modalonly = true;

		o = s.taboption('tls', form.Value, 'tls_sni', _('TLS SNI'),
			_('Used to verify the hostname on the returned certificates unless insecure is given.'));
		o.depends('tls', '1');
		o.modalonly = true;

		o = s.taboption('tls', form.DynamicList, 'tls_alpn', _('TLS ALPN'),
			_('List of supported application level protocols, in order of preference.'));
		o.depends('tls', '1');
		o.modalonly = true;

		o = s.taboption('tls', form.ListValue, 'tls_min_version', _('Minimum TLS version'),
			_('The minimum TLS version that is acceptable.'));
		o.value('', _('Default'));
		for (let i of sb.tls_versions)
			o.value(i);
		o.depends('tls', '1');
		o.modalonly = true;

		o = s.taboption('tls', form.ListValue, 'tls_max_version', _('Maximum TLS version'),
			_('The maximum TLS version that is acceptable.'));
		o.value('', _('Default'));
		for (let i of sb.tls_versions)
			o.value(i);
		o.depends('tls', '1');
		o.modalonly = true;

		o = s.taboption('tls', sb.CBIStaticList, 'tls_cipher_suites', _('Cipher suites'),
			_('The elliptic curves that will be used in an ECDHE handshake, in preference order. If empty, the default will be used.'));
		for (let i of sb.tls_cipher_suites)
			o.value(i);
		o.depends('tls', '1');
		o.optional = true;
		o.modalonly = true;

		o = s.taboption('tls', sb.CBIStaticList, 'tls_curve_preferences', _('TLS curve preferences'),
			_('Preferred TLS key exchange curves. Leave empty to use the core default.'));
		o.value('X25519');
		o.value('X25519MLKEM768');
		o.value('P256');
		o.value('P384');
		o.value('P521');
		o.depends('tls', '1');
		o.optional = true;
		o.modalonly = true;

		o = s.taboption('tls', form.Value, 'tls_handshake_timeout', _('TLS handshake timeout'),
			_('Maximum TLS handshake duration in seconds. Leave empty for the core default.'));
		o.datatype = 'uinteger';
		o.depends('tls', '1');
		o.modalonly = true;

		if (features.with_acme) {
			o = s.taboption('tls', form.Flag, 'tls_acme', _('Enable ACME'),
				_('Use ACME TLS certificate issuer.'));
			o.depends('tls', '1');
			o.modalonly = true;

			o = s.taboption('tls', form.DynamicList, 'tls_acme_domain', _('Domains'));
			o.datatype = 'hostname';
			o.depends('tls_acme', '1');
			o.rmempty = false;
			o.modalonly = true;

			o = s.taboption('tls', form.Value, 'tls_acme_dsn', _('Default server name'),
				_('Server name to use when choosing a certificate if the ClientHello\'s ServerName field is empty.'));
			o.depends('tls_acme', '1');
			o.rmempty = false;
			o.modalonly = true;

			o = s.taboption('tls', form.Value, 'tls_acme_email', _('Email'),
				_('The email address to use when creating or selecting an existing ACME server account.'));
			o.depends('tls_acme', '1');
			o.validate = function(section_id, value) {
				if (section_id) {
					if (!value)
						return _('Expecting: %s').format('non-empty value');
					else if (!value.match(/^[^\s@]+@[^\s@]+\.[^\s@]+$/))
						return _('Expecting: %s').format('valid email address');
				}

				return true;
			}
			o.modalonly = true;

			o = s.taboption('tls', form.Value, 'tls_acme_provider', _('CA provider'),
				_('The ACME CA provider to use.'));
			o.value('letsencrypt', _('Let\'s Encrypt'));
			o.value('zerossl', _('ZeroSSL'));
			o.depends('tls_acme', '1');
			o.rmempty = false;
			o.modalonly = true;

			o = s.taboption('tls', form.Flag, 'tls_dns01_challenge', _('DNS-01 challenge'))
			o.depends('tls_acme', '1');
			o.modalonly = true;

			o = s.taboption('tls', form.ListValue, 'tls_dns01_provider', _('DNS provider'));
			o.value('alidns', _('AliDNS'));
			o.value('cfdns', _('Cloudflare'));
			o.depends('tls_dns01_challenge', '1');
			o.default = 'cfdns';
			o.rmempty = false;
			o.modalonly = true;

			o = s.taboption('tls', form.Value, 'tls_dns01_ali_akid', _('Access key ID'));
			o.password = true;
			o.depends('tls_dns01_provider', 'alidns');
			o.rmempty = false;
			o.modalonly = true;

			o = s.taboption('tls', form.Value, 'tls_dns01_ali_aksec', _('Access key secret'));
			o.password = true;
			o.depends('tls_dns01_provider', 'alidns');
			o.rmempty = false;
			o.modalonly = true;

			o = s.taboption('tls', form.Value, 'tls_dns01_ali_rid', _('Region ID'));
			o.depends('tls_dns01_provider', 'alidns');
			o.rmempty = false;
			o.modalonly = true;

			o = s.taboption('tls', form.Value, 'tls_dns01_cf_api_token', _('API token'));
			o.password = true;
			o.depends('tls_dns01_provider', 'cfdns');
			o.rmempty = false;
			o.modalonly = true;

			o = s.taboption('tls', form.Flag, 'tls_acme_dhc', _('Disable HTTP challenge'));
			o.depends('tls_dns01_challenge', '0');
			o.modalonly = true;

			o = s.taboption('tls', form.Flag, 'tls_acme_dtac', _('Disable TLS ALPN challenge'));
			o.depends('tls_dns01_challenge', '0');
			o.modalonly = true;

			o = s.taboption('tls', form.Value, 'tls_acme_ahp', _('Alternative HTTP port'),
				_('The alternate port to use for the ACME HTTP challenge; if non-empty, this port will be used instead of 80 to spin up a listener for the HTTP challenge.'));
			o.datatype = 'port';
			o.depends('tls_dns01_challenge', '0');
			o.modalonly = true;

			o = s.taboption('tls', form.Value, 'tls_acme_atp', _('Alternative TLS port'),
				_('The alternate port to use for the ACME TLS-ALPN challenge; the system must forward 443 to this port for challenge to succeed.'));
			o.datatype = 'port';
			o.depends('tls_dns01_challenge', '0');
			o.modalonly = true;

			o = s.taboption('tls', form.Flag, 'tls_acme_external_account', _('External account binding'),
				_('EAB (External Account Binding) contains information necessary to bind or map an ACME account to some other account known by the CA.' +
				'<br/>External account bindings are "used to associate an ACME account with an existing account in a non-ACME system, such as a CA customer database.'));
			o.depends('tls_acme', '1');
			o.modalonly = true;

			o = s.taboption('tls', form.Value, 'tls_acme_ea_keyid', _('External account key ID'));
			o.password = true;
			o.depends('tls_acme_external_account', '1');
			o.rmempty = false;
			o.modalonly = true;

			o = s.taboption('tls', form.Value, 'tls_acme_ea_mackey', _('External account MAC key'));
			o.password = true;
			o.depends('tls_acme_external_account', '1');
			o.rmempty = false;
			o.modalonly = true;
		}

		o = s.taboption('tls', form.Flag, 'tls_reality', _('REALITY'));
		o.depends({'tls': '1', 'tls_acme': '0', 'type': /^(anytls|vless)$/});
		o.depends({'tls': '1', 'tls_acme': null, 'type': /^(anytls|vless)$/});
		o.modalonly = true;

		o = s.taboption('tls', CBIGenValue, 'tls_reality_private_key', _('REALITY private key'));
		o.password = true;
		o.sbp_options = {
			type: 'reality-keypair',
			params: '',
			callback: function(result) {
				return [
					[this.option, result.private_key],
					['tls_reality_public_key', result.public_key]
				]
			}
		}
		o.depends('tls_reality', '1');
		o.rmempty = false;
		o.modalonly = true;

		o = s.taboption('tls', form.Value, 'tls_reality_public_key', _('REALITY public key'));
		o.depends('tls_reality', '1');
		o.modalonly = true;

		o = s.taboption('tls', form.DynamicList, 'tls_reality_short_id', _('REALITY short ID'));
		o.depends('tls_reality', '1');
		o.rmempty = false;
		o.modalonly = true;

		o = s.taboption('tls', form.Value, 'tls_reality_max_time_difference', _('Max time difference'),
			_('The maximum time difference between the server and the client.'));
		o.depends('tls_reality', '1');
		o.modalonly = true;

		o = s.taboption('tls', form.Value, 'tls_reality_server_addr', _('Handshake server address'));
		o.datatype = 'hostname';
		o.depends('tls_reality', '1');
		o.rmempty = false;
		o.modalonly = true;

		o = s.taboption('tls', form.Value, 'tls_reality_server_port', _('Handshake server port'));
		o.datatype = 'port';
		o.depends('tls_reality', '1');
		o.rmempty = false;
		o.modalonly = true;

		o = s.taboption('tls', form.Value, 'tls_cert_path', _('Certificate path'),
			_('The server public key, in PEM format.'));
		o.value('/etc/sbproxy/certs/server_publickey.pem');
		o.depends({'tls': '1', 'tls_acme': '0', 'tls_reality': null});
		o.depends({'tls': '1', 'tls_acme': '0', 'tls_reality': '0'});
		o.depends({'tls': '1', 'tls_acme': null, 'tls_reality': '0'});
		o.depends({'tls': '1', 'tls_acme': null, 'tls_reality': null});
		o.validate = sb.validateCertificatePath;
		o.rmempty = false;
		o.modalonly = true;

		o = s.taboption('tls', form.Button, '_upload_cert', _('Upload certificate'),
			_('<strong>Save your configuration before uploading files!</strong>'));
		o.inputstyle = 'action';
		o.inputtitle = _('Upload...');
		o.depends({'tls': '1', 'tls_cert_path': '/etc/sbproxy/certs/server_publickey.pem'});
		o.onclick = L.bind(sb.uploadCertificate, this, _('certificate'), 'server_publickey');
		o.modalonly = true;

		o = s.taboption('tls', form.Value, 'tls_key_path', _('Key path'),
			_('The server private key, in PEM format.'));
		o.value('/etc/sbproxy/certs/server_privatekey.pem');
		o.depends({'tls': '1', 'tls_acme': '0', 'tls_reality': '0'});
		o.depends({'tls': '1', 'tls_acme': '0', 'tls_reality': null});
		o.depends({'tls': '1', 'tls_acme': null, 'tls_reality': '0'});
		o.depends({'tls': '1', 'tls_acme': null, 'tls_reality': null});
		o.validate = sb.validateCertificatePath;
		o.rmempty = false;
		o.modalonly = true;

		o = s.taboption('tls', form.Button, '_upload_key', _('Upload key'),
			_('<strong>Save your configuration before uploading files!</strong>'));
		o.inputstyle = 'action';
		o.inputtitle = _('Upload...');
		o.depends({'tls': '1', 'tls_key_path': '/etc/sbproxy/certs/server_privatekey.pem'});
		o.onclick = L.bind(sb.uploadCertificate, this, _('Private key'), 'server_privatekey');
		o.modalonly = true;

		o = s.taboption('tls', form.TextValue, 'tls_ech_key', _('ECH key'));
		o.placeholder = '-----BEGIN ECH KEYS-----\nACBE2+piYBLrOywCbRYU+ZpEkk8keeBlUXbKqLRmQ/68FwBL/g0ARwAAIAAgn8HI\n93RfdV/LaDk+LC9H4h+4WhVBFmWKdhiT3vvpGi8ACAABAAEAAQADABRvdXRlci1z\nbmkuYW55LmRvbWFpbgAA\n-----END ECH KEYS-----';
		o.monospace = true;
		o.cols = 30
		o.rows = 3;
		o.sbp_options = {
			type: 'ech-keypair',
			params: '',
			callback: function(result) {
				return [
					[this.option, result.ech_key],
					['tls_ech_config', result.ech_cfg]
				]
			}
		}
		o.renderWidget = function(section_id, option_index, cfgvalue) {
			let node = form.TextValue.prototype.renderWidget.apply(this, arguments);
			if (this.map.readonly)
				return node;
			const cbid = this.cbid(section_id) + '._outer_sni';

			node.appendChild(E('div',  { 'class': 'control-group' }, [
				E('input', {
					id: cbid,
					class: 'cbi-input-text',
					style: 'width: 10em',
					placeholder: 'outer-sni.any.domain'
				}),
				E('button', {
					class: 'cbi-button cbi-button-add',
					click: ui.createHandlerFn(this, () => {
						this.sbp_options.params = document.getElementById(cbid).value;

						return handleGenKey.call(this, this.sbp_options);
					})
				}, [ _('Generate') ])
			]));

			return node;
		}
		o.depends('tls', '1');
		o.modalonly = true;

		o = s.taboption('tls', form.TextValue, 'tls_ech_config', _('ECH config'));
		o.placeholder = '-----BEGIN ECH CONFIGS-----\nAEv+DQBHAAAgACCfwcj3dF91X8toOT4sL0fiH7haFUEWZYp2GJPe++kaLwAIAAEA\nAQABAAMAFG91dGVyLXNuaS5hbnkuZG9tYWluAAA=\n-----END ECH CONFIGS-----';
		o.monospace = true;
		o.cols = 30
		o.rows = 3;
		o.depends('tls', '1');
		o.modalonly = true;
		/* TLS config end */

		/* Extra settings start */
		o = s.taboption('advanced', form.Flag, 'tcp_fast_open', _('TCP fast open'),
			_('Enable tcp fast open for listener.'));
		o.depends({'network': 'udp', '!reverse': true});
		o.modalonly = true;

		o = s.taboption('advanced', form.Flag, 'tcp_multi_path', _('TCP multi-path'));
		o.depends({'network': 'udp', '!reverse': true});
		o.modalonly = true;

		o = s.taboption('advanced', form.Flag, 'udp_fragment', _('UDP fragment'),
			_('Enable UDP fragmentation.'));
		o.depends({'network': 'tcp', '!reverse': true});
		o.modalonly = true;

		o = s.taboption('advanced', form.Value, 'udp_timeout', _('UDP NAT expiration time'),
			_('In seconds.'));
		o.datatype = 'uinteger';
		o.placeholder = '300';
		o.depends({'network': 'tcp', '!reverse': true});
		o.modalonly = true;

		o = s.taboption('advanced', form.ListValue, 'network', _('Network'));
		o.value('tcp', _('TCP'));
		o.value('udp', _('UDP'));
		o.value('', _('Both'));
		o.depends('type', 'naive');
		o.depends('type', 'shadowsocks');
		o.modalonly = true;

		o = s.taboption('advanced', widgets.DeviceSelect, 'bind_interface', _('Bind interface'),
			_('The network interface to bind to.'));
		o.multiple = false;
		o.noaliases = true;
		o.modalonly = true;

		o = s.taboption('advanced', form.Flag, 'reuse_addr', _('Reuse address'),
			_('Reuse listener address.'));
		o.modalonly = true;
		/* Extra settings end */

		settings.grid(s, 'server', _('Add a server'), (root, open) => arrangeServer(root, open, !m.addedSection));

		const renderContents = s.renderContents;
		s.renderContents = function(...args) {
			const section = renderContents.apply(this, args);
			const header = section.querySelector('tr.cbi-section-table-titles');
			if (header?.hasAttribute('data-title')) {
				const title = header.getAttribute('data-title');
				header.removeAttribute('data-title');
				header.prepend(E('th', { class: 'th cbi-section-table-cell' }, [title]));
			}
			for (const row of section.querySelectorAll('tr[data-sid]')) {
				const id = row.dataset.sid;
				const name = serverName(uci.get(data[0], id, 'label') || id);
				const cell = row.querySelector(':scope > .cbi-section-table-titles');
				if (cell) {
					cell.replaceChildren(name);
				} else {
					row.removeAttribute('data-title');
					row.prepend(E('td', { class: 'td cbi-value-field cbi-section-table-titles' }, [name]));
				}
			}
			return section;
		};
		return settings.render(m, 'server');
	}
});

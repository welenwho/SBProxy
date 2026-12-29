/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2022-2025 ImmortalWrt.org
 */

'use strict';
'require dom';
'require form';
'require poll';
'require rpc';
'require uci';
'require ui';
'require view';

/* Thanks to luci-app-aria2 */
const css = '				\
#log_textarea {				\
	padding: 10px;			\
	text-align: left;		\
}					\
#log_textarea pre {			\
	padding: .5rem;			\
	word-break: break-all;		\
	margin: 0;			\
}					\
.description {				\
	background-color: #33ccff;	\
}';

const connectionSites = [
	{ type: 'baidu', name: _('Baidu'), url: 'https://www.baidu.com/' },
	{ type: 'bilibili', name: _('Bilibili'), url: 'https://www.bilibili.com/' },
	{ type: 'jd', name: _('JD'), url: 'https://www.jd.com/' },
	{ type: 'google', name: _('Google'), url: 'https://www.google.com/' },
	{ type: 'github', name: _('GitHub'), url: 'https://github.com/' },
	{ type: 'youtube', name: _('YouTube'), url: 'https://www.youtube.com/' }
];

// Each request tests one batch within the standard LuCI RPC timeout.
const connectionTestTimeout = 12000;

const readProbeSettings = rpc.declare({
	object: 'luci.sbproxy', method: 'probe_settings', expect: { '': {} }
});
const saveProbeSettings = rpc.declare({
	object: 'luci.sbproxy', method: 'probe_low_memory_set', params: ['enabled'], expect: { '': {} }, reject: true
});
const runNetworkDiagnostics = rpc.declare({
	object: 'luci.sbproxy', method: 'network_diagnostics', expect: { '': {} }, reject: true
});

function probeError(code) {
	return code === 'probe_busy' ? _('Another network test is running. Try again when it finishes.') :
		_('Unable to complete the network test.');
}

function renderProbeSettings() {
	const field = E('input', { type: 'checkbox', disabled: true });
	const message = E('span', { role: 'status' });
	let enabled;
	L.resolveDefault(readProbeSettings(), {}).then((settings) => {
		if (typeof settings.low_memory !== 'boolean') {
			dom.content(message, _('Unable to read the test settings.'));
			return;
		}
		enabled = settings.low_memory;
		field.checked = enabled;
		field.disabled = typeof L.hasViewPermission === 'function' && !L.hasViewPermission();
	});
	field.addEventListener('change', async () => {
		field.disabled = true;
		dom.content(message, '');
		try {
			const result = await saveProbeSettings(field.checked ? '1' : '0');
			if (typeof result.low_memory !== 'boolean')
				throw new Error('no settings returned');
			enabled = result.low_memory;
			dom.content(message, _('Test settings saved.'));
		} catch (e) {
			dom.content(message, _('Unable to save the test settings.'));
		} finally {
			field.checked = enabled;
			field.disabled = false;
		}
	});
	return E('div', {}, [
		E('label', {}, [field, ' ', _('Low-memory testing')]),
		E('p', {}, _('Runs up to four node tests or two website tests at a time. Larger lists take longer.')),
		message
	]);
}

function renderNetworkDiagnostics() {
	const labels = {
		wan: _('WAN interfaces'),
		default_route: _('Main-table default route'),
		client_core: _('Client core and listeners'),
		server_core: _('Server core and listeners'),
		dnsmasq: _('dnsmasq forwarding configuration'),
		local_dns: _('Local DNS lookup'),
		tun: _('TUN interface and rules'),
		proxy: _('Local proxy path to Google')
	};
	const states = { pass: _('Passed'), fail: _('Failed'), skip: _('Skipped'), unknown: _('Unknown') };
	const reasons = {
		wan_up: _('WAN or WAN6 is up.'),
		wan_down: _('The configured WAN interfaces report down.'),
		wan_unavailable: _('WAN and WAN6 status is unavailable. This router may use a different uplink.'),
		default_route_present: _('An IPv4 or IPv6 default route exists in the main table.'),
		default_route_missing: _('No IPv4 or IPv6 default route is present in the main table.'),
		route_unavailable: _('Routing table information is unavailable.'),
		role_disabled: _('This service is disabled.'),
		service_unavailable: _('Unable to read service status.'),
		core_stopped: _('The expected core is not running.'),
		runtime_config_unavailable: _('Unable to read the running core configuration.'),
		missing_listener: _('The core is missing an expected listener.'),
		core_mismatch: _('The live process does not match the expected core.'),
		core_listening: _('The expected core is running and owns the required listeners.'),
		proxy_disabled: _('Client proxying is disabled.'),
		invalid_local_port: _('The configured local port is invalid.'),
		dnsmasq_unavailable: _('Unable to read the primary dnsmasq configuration.'),
		dnsmasq_redirect_present: _('The forwarding files point to the local SBProxy DNS listener.'),
		dnsmasq_redirect_missing: _('The expected dnsmasq forwarding configuration is missing.'),
		dns_probe_unavailable: _('The local DNS probe is unavailable.'),
		dns_resolved: _('The router received a DNS answer through loopback.'),
		dns_lookup_failed: _('No DNS answer was received through loopback.'),
		invalid_tun_name: _('The configured TUN interface name is invalid.'),
		tun_missing: _('The configured TUN interface is missing.'),
		nft_unavailable: _('Unable to read nftables rules.'),
		tun_rules_missing: _('The sing-box nftables table or prerouting hook is missing.'),
		tun_rules_present: _('The TUN interface and sing-box prerouting hook are present.'),
		core_not_ready: _('The client core is unavailable.'),
		proxy_probe_unavailable: _('No proxy test result was returned.'),
		proxy_http_response: _('HTTPS transport connected. The target returned HTTP %s.'),
		proxy_transport_only: _('HTTPS transport connected. No HTTP status was received.'),
		proxy_timeout: _('The proxy path timed out.'),
		proxy_connection_failed: _('Unable to connect over the proxy path.')
	};
	const feedback = E('p', { role: 'status' });
	const table = E('table', { class: 'table' }, [
		E('tr', { class: 'tr table-titles' }, [
			E('th', { class: 'th' }, _('Check')),
			E('th', { class: 'th' }, _('Result')),
			E('th', { class: 'th' }, _('Details'))
		])
	]);
	table.hidden = true;
	const button = E('button', { class: 'btn cbi-button cbi-button-action', type: 'button' },
		[ _('Run network diagnostics') ]);
	button.addEventListener('click', async () => {
		if (button.disabled)
			return;
		button.disabled = true;
		table.hidden = true;
		dom.content(feedback, _('Testing...'));
		try {
			const result = await runNetworkDiagnostics();
			if (!Array.isArray(result?.checks)) {
				dom.content(feedback, probeError(result?.error));
				return;
			}
			const rows = result.checks.filter((row) => labels[row.id]).map((row) => {
				let reason = reasons[row.reason] || states.unknown;
				if (row.reason === 'proxy_http_response')
					reason = reason.format(row.http_code);
				return [ labels[row.id], states[row.state] || states.unknown, reason ];
			});
			cbi_update_table(table, rows);
			table.hidden = false;
			dom.content(feedback, '');
		} catch (e) {
			dom.content(feedback, probeError());
		} finally {
			button.disabled = false;
		}
	});
	return E('div', { class: 'cbi-map' }, [
		E('h3', {}, _('Network diagnostics')),
		E('p', {}, _('These checks run on the router. Test a new connection from an affected LAN device to verify transparent proxying on its path.')),
		button,
		feedback,
		table
	]);
}

function getConnectionStatus() {
	const callConnStat = rpc.declare({
		object: 'luci.sbproxy',
		method: 'connection_check',
		params: ['site', 'offset'],
		expect: { '': {} }
	});

	const table = E('table', { 'class': 'table' }, [
		E('tr', { 'class': 'tr table-titles' }, [
			E('th', { 'class': 'th' }, _('Website')),
			E('th', { 'class': 'th' }, _('URL')),
			E('th', { 'class': 'th' }, _('Connectivity')),
			E('th', { 'class': 'th' }, _('Latency'))
		])
	]);
	const statusElements = {};
	const rows = connectionSites.map((site) => {
		const state = E('strong', { 'style': 'color:gray' }, '-');
		const latency = E('span', {}, '-');
		statusElements[site.type] = { state, latency };

		return [
			site.name,
			E('a', {
				'href': site.url,
				'target': '_blank',
				'rel': 'noreferrer noopener',
				'style': 'word-break:break-all'
			}, site.url),
			state,
			latency
		];
	});
	cbi_update_table(table, rows);

	let running = false;
	let testButton;
	const feedback = E('p', { role: 'status' });

	const updateResult = (site, result) => {
		const elements = statusElements[site];
		if (!elements)
			return;

		if (result?.result) {
			elements.state.style.setProperty('color', 'green');
			dom.content(elements.state, result.http_code ? _('HTTP %s').format(result.http_code) : _('Success'));
			dom.content(elements.latency, _('%s ms').format(result.latency_ms));
		} else {
			elements.state.style.setProperty('color', 'red');
			dom.content(elements.state, result?.error ? _('Unknown') : result?.timed_out ? _('Timed out') : _('Failed'));
			dom.content(elements.latency, '-');
		}
	};

	const runBatch = (offset) => new Promise((resolve) => {
		const timer = window.setTimeout(() => resolve({ timed_out: true }), connectionTestTimeout);
		L.resolveDefault(callConnStat('all', offset), { error: 'probe_failed' }).then((result) => {
			window.clearTimeout(timer);
			resolve(result);
		});
	});

	const runAllTests = async () => {
		if (running)
			return;
		running = true;
		testButton.disabled = true;
		dom.content(feedback, '');
		connectionSites.forEach((site) => {
			const elements = statusElements[site.type];
			elements.state.style.setProperty('color', 'gray');
			dom.content(elements.state, _('Testing...'));
			dom.content(elements.latency, '-');
		});

		let offset = 0;
		const completed = new Set();
		try {
			while (offset < connectionSites.length) {
				const result = await runBatch(offset);
				if (result.error)
					dom.content(feedback, probeError(result.error));
				for (const item of (Array.isArray(result.results) ? result.results : [])) {
					completed.add(item.site);
					updateResult(item.site, item);
				}
				if (!Number.isInteger(result.next_offset) || result.next_offset <= offset) {
					for (const site of connectionSites)
						if (!completed.has(site.type))
							updateResult(site.type, { timed_out: !!result.timed_out, error: result.error });
					break;
				}
				offset = result.next_offset;
			}
		} finally {
			running = false;
			testButton.disabled = false;
		}
	};

	testButton = E('button', {
		'class': 'btn cbi-button cbi-button-action',
		'style': 'margin-left:4px',
		'click': ui.createHandlerFn(this, runAllTests)
	}, [ _('Test all') ]);

	const view = E('div', { 'class': 'cbi-map' }, [
		E('h3', { 'name': 'content', 'style': 'align-items:center;display:flex' }, [
			_('Connection Status'),
			testButton
		]),
		E('div', { 'class': 'cbi-section' }, [ renderProbeSettings(), feedback, table ])
	]);

	return view;
}

function getRuntimeLog(o, name, _option_index, section_id, _in_table) {
	const filename = o.option.split('_')[1];

	let section, log_level_el;
	switch (filename) {
	case 'sbproxy':
		section = null;
		break;
	case 'sing-box-c':
		section = 'config';
		break;
	case 'sing-box-s':
		section = 'server';
		break;
	}

	if (section) {
		const selected = uci.get('sbproxy', section, 'log_level') || 'warn';
		const choices = {
			trace: _('Trace'),
			debug: _('Debug'),
			info: _('Info'),
			warn: _('Warn'),
			error: _('Error'),
			fatal: _('Fatal'),
			panic: _('Panic')
		};

		log_level_el = E('select', {
			'id': o.cbid(section_id),
			'class': 'cbi-input-select',
			'style': 'margin-left: 4px; width: 6em;',
			'change': ui.createHandlerFn(this, (ev) => {
				uci.set('sbproxy', section, 'log_level', ev.target.value);
				return o.map.save(null, true).then(() => {
					ui.changes.apply(true);
				});
			})
		});

		Object.keys(choices).forEach((v) => {
			log_level_el.appendChild(E('option', {
				'value': v,
				'selected': (v === selected) ? '' : null
			}, [ choices[v] ]));
		});
	}

	const callLogTail = rpc.declare({
		object: 'luci.sbproxy',
		method: 'log_tail',
		params: ['type', 'token'],
		expect: { '': {} },
		reject: true
	});

	const callLogClean = rpc.declare({
		object: 'luci.sbproxy',
		method: 'log_clean',
		params: ['type'],
		expect: { '': {} },
		reject: true
	});

	const log_textarea = E('div', { 'id': 'log_textarea' },
		E('img', {
			'src': L.resource('icons/loading.svg'),
			'alt': _('Loading'),
			'style': 'vertical-align:middle'
		}, _('Collecting data...'))
	);

	const interval = Math.max(10, L.env.pollinterval);
	let token = '', shown, generation = 0, cleaning = false;
	function showLog(text) {
		if (shown === text) return;
		shown = text;
		dom.content(log_textarea, E('pre', { 'wrap': 'pre' }, [text]));
	}
	function showLogError(error) {
		token = '';
		showLog(_('Unknown error: %s.').format(error));
	}
	poll.add(async () => {
		if (document.hidden || cleaning) return;
		const requested = generation;
		try {
			const result = await callLogTail(filename, token);
			if (document.hidden || requested !== generation || result.busy || result.unchanged) return;
			if (result.missing) {
				token = '';
				showLog(_('Log file does not exist.'));
			} else if (typeof result.text === 'string' && result.token) {
				token = result.token;
				showLog(result.text.trim() || _('Log is empty.'));
			} else {
				showLogError(result.error || _('Failed'));
			}
		} catch (error) {
			if (!document.hidden && requested === generation)
				showLogError(error);
		}
	}, interval);

	async function cleanLog() {
		generation++;
		cleaning = true;
		try {
			const result = await callLogClean(filename);
			if (!result.result) {
				showLogError(result.error || _('Failed'));
				return;
			}
			token = '';
			showLog(_('Log is empty.'));
		} catch (error) {
			showLogError(error);
		} finally {
			cleaning = false;
		}
	}

	return E([
		E('style', [ css ]),
		E('div', {'class': 'cbi-map'}, [
			E('h3', {'name': 'content', 'style': 'align-items: center; display: flex;'}, [
				_('%s Log').format(name),
				log_level_el || '',
				E('button', {
					'class': 'btn cbi-button cbi-button-action',
					'style': 'margin-left: 4px;',
					'click': ui.createHandlerFn(this, cleanLog)
				}, [ _('Clean log') ])
			]),
			E('div', {'class': 'cbi-section'}, [
				log_textarea,
				E('div', {'style': 'text-align:right'},
					E('small', {}, _('Refresh every %s seconds.').format(interval))
				)
			])
		])
	]);
}

return view.extend({
	render() {
		let m, s, o;

		m = new form.Map('sbproxy');

		s = m.section(form.NamedSection, 'config', 'sbproxy');
		s.anonymous = true;

		o = s.option(form.DummyValue, '_connection_status');
		o.render = L.bind(getConnectionStatus, this);

		o = s.option(form.DummyValue, '_network_diagnostics');
		o.render = renderNetworkDiagnostics;

		s = m.section(form.NamedSection, 'config', 'sbproxy');
		s.anonymous = true;

		o = s.option(form.DummyValue, '_sbproxy_logview');
		o.render = L.bind(getRuntimeLog, this, o, _('SBProxy'));

		o = s.option(form.DummyValue, '_sing-box-c_logview');
		o.render = L.bind(getRuntimeLog, this, o, _('sing-box Client'));

		o = s.option(form.DummyValue, '_sing-box-s_logview');
		o.render = L.bind(getRuntimeLog, this, o, _('sing-box Server'));

		return m.render();
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});

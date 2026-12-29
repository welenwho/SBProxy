/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2022-2025 ImmortalWrt.org
 */

'use strict';
'require poll';
'require rpc';
'require uci';
'require ui';
'require view';
'require sbproxy-ui as sbpUI';

const connectionSites = [
	{ type: 'baidu', name: _('Baidu'), url: 'https://www.baidu.com/' },
	{ type: 'bilibili', name: _('Bilibili'), url: 'https://www.bilibili.com/' },
	{ type: 'jd', name: _('JD'), url: 'https://www.jd.com/' },
	{ type: 'google', name: _('Google'), url: 'https://www.google.com/' },
	{ type: 'github', name: _('GitHub'), url: 'https://github.com/' },
	{ type: 'youtube', name: _('YouTube'), url: 'https://www.youtube.com/' }
];

const callServiceList = rpc.declare({
	object: 'service', method: 'list', params: ['name'], expect: { '': {} }, reject: true
});
const readProbeSettings = rpc.declare({
	object: 'luci.sbproxy', method: 'probe_settings', expect: { '': {} }, reject: true
});
const saveProbeSettings = rpc.declare({
	object: 'luci.sbproxy', method: 'probe_low_memory_set', params: ['enabled'], expect: { '': {} }, reject: true
});
const runNetworkDiagnostics = rpc.declare({
	object: 'luci.sbproxy', method: 'network_diagnostics', expect: { '': {} }, reject: true, nobatch: true
});
const callConnectionCheck = rpc.declare({
	object: 'luci.sbproxy', method: 'connection_check', params: ['site', 'offset'],
	expect: { '': {} }, reject: true, nobatch: true
});
const callLogTail = rpc.declare({
	object: 'luci.sbproxy', method: 'log_tail', params: ['type', 'token'], expect: { '': {} }, reject: true
});
const callLogClean = rpc.declare({
	object: 'luci.sbproxy', method: 'log_clean', params: ['type'], expect: { '': {} }, reject: true
});

function setText(element, text, state) {
	if (element.textContent !== text)
		element.textContent = text;
	if (state && element.dataset.state !== state)
		element.dataset.state = state;
}

function resultTable(labels, body) {
	return E('table', { class: 'sbp-list sbp-table' }, [
		E('thead', [ E('tr', labels.map((label) => E('th', { scope: 'col' }, label))) ]),
		body
	]);
}

function renderServiceStatus(config) {
	const mode = config && uci.get('sbproxy', 'config', 'routing_mode');
	const outbound = config && (mode === 'custom' ? uci.get('sbproxy', 'routing', 'default_outbound') :
		uci.get('sbproxy', 'config', 'main_node'));
	const proxy = config && mode !== 'disabled' && !!outbound && outbound !== 'nil';
	const tailscale = config && uci.get('sbproxy', 'tailscale', 'enabled') === '1';
	const server = config && uci.get('sbproxy', 'server', 'enabled') === '1';
	const clientState = E('strong', { class: 'sbp-status' }, _('Loading'));
	const serverState = E('strong', { class: 'sbp-status' }, _('Loading'));
	const notice = E('p', { class: 'sbp-notice', role: 'status' });
	const summary = E('section', { class: 'sbp-summary', 'aria-label': _('Service Status') }, [
		E('dl', { class: 'sbp-facts' }, [
			E('div', [ E('dt', _('Client proxy')), E('dd', config ? (proxy ? _('Enabled') : _('Disabled')) : _('Unknown')) ]),
			E('div', [ E('dt', _('Tailscale')), E('dd', config ? (tailscale ? _('Enabled') : _('Disabled')) : _('Unknown')) ]),
			E('div', [ E('dt', _('sing-box Client')), E('dd', [ clientState ]) ]),
			E('div', [ E('dt', _('sing-box Server')), E('dd', [ serverState ]) ])
		]),
		notice
	]);
	let pending = false;
	const refresh = async () => {
		if (!summary.isConnected) {
			poll.remove(refresh);
			document.removeEventListener('visibilitychange', refresh);
			return;
		}
		if (document.hidden || pending)
			return;
		pending = true;
		const service = await L.resolveDefault(callServiceList('sbproxy'), null);
		pending = false;
		if (document.hidden || !summary.isConnected)
			return;
		const instances = service?.sbproxy?.instances;
		const clientRunning = instances?.['sing-box-c']?.running === true;
		const serverRunning = instances?.['sing-box-s']?.running === true;
		const showCore = (element, running, expected) => {
			if (!service)
				setText(element, _('Unknown'), 'warning');
			else if (running)
				setText(element, _('Running'), 'success');
			else if (config && !expected)
				setText(element, _('Disabled'), 'neutral');
			else
				setText(element, _('Not running'), expected ? 'error' : 'neutral');
		};
		showCore(clientState, clientRunning, proxy || tailscale);
		showCore(serverState, serverRunning, server);
		if (!service)
			setText(notice, _('Unable to read service status.'), 'warning');
		else if (((proxy || tailscale) && !clientRunning) || (server && !serverRunning))
			setText(notice, _('An enabled core is down. Run network diagnostics or open the logs.'), 'warning');
		else
			setText(notice, '', 'neutral');
	};
	// LuCI mounts the rendered node on the next microtask.
	window.setTimeout(() => {
		if (!summary.isConnected)
			return;
		poll.add(refresh, Math.max(10, L.env.pollinterval));
		document.addEventListener('visibilitychange', refresh);
		refresh();
	}, 0);
	return summary;
}

function createProbeControls() {
	const controls = new Map();
	let busy = false;
	function update() {
		for (const [control, enabled] of controls)
			control.disabled = busy || !enabled();
	}
	return {
		add(control, enabled = () => true) {
			controls.set(control, enabled);
			update();
		},
		update,
		async run(action) {
			if (busy)
				return;
			busy = true;
			update();
			try {
				await action();
			} finally {
				busy = false;
				update();
			}
		}
	};
}

async function waitForProbe(request, timeout) {
	let timer;
	try {
		return await Promise.race([
			request,
			new Promise((resolve) => { timer = window.setTimeout(() => resolve({ timed_out: true }), timeout); })
		]);
	} catch (error) {
		if (error?.message === 'XHR request timed out')
			return { timed_out: true };
		throw error;
	} finally {
		window.clearTimeout(timer);
	}
}

function probeError(code) {
	if (code === 'probe_busy')
		return _('Another network test is running. Try again when it finishes.');
	if (code === 'invalid_proxy_port')
		return _('The configured local port is invalid.');
	return _('Unable to complete the network test.');
}

function renderProbeSettings(controls, readonly) {
	const field = E('input', { type: 'checkbox', disabled: true });
	const message = E('p', { role: 'status', class: 'sbp-notice' });
	let enabled;
	controls.add(field, () => !readonly && typeof enabled === 'boolean');
	L.resolveDefault(readProbeSettings(), {}).then((settings) => {
		if (typeof settings?.low_memory !== 'boolean') {
			setText(message, _('Unable to read the test settings.'), 'warning');
			return;
		}
		enabled = settings.low_memory;
		field.checked = enabled;
		controls.update();
	});
	field.addEventListener('change', () => controls.run(async () => {
		setText(message, '');
		try {
			const result = await saveProbeSettings(field.checked ? '1' : '0');
			if (typeof result?.low_memory !== 'boolean')
				throw new Error('no settings returned');
			enabled = result.low_memory;
			setText(message, _('Test settings saved.'), 'neutral');
		} catch (error) {
			setText(message, _('Unable to save the test settings.'), 'error');
		} finally {
			field.checked = enabled;
		}
	}));
	return E('details', { class: 'sbp-disclosure sbp-section' }, [
		E('summary', _('Test settings')),
		E('div', { class: 'sbp-field' }, [ E('label', [ field, _('Low-memory testing') ]) ]),
		E('p', { class: 'sbp-meta' }, _('Runs up to four node tests or two website tests at a time. Larger lists take longer.')),
		message
	]);
}

function renderNetworkDiagnostics(controls) {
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
	const states = { pass: ['success', _('Passed')], fail: ['error', _('Failed')],
		skip: ['neutral', _('Skipped')], unknown: ['warning', _('Unknown')] };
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

	const feedback = E('p', { class: 'sbp-notice', role: 'status' });
	const body = E('tbody');
	const table = resultTable([ _('Check'), _('Result'), _('Details') ], body);
	table.hidden = true;
	const button = E('button', { class: 'btn cbi-button cbi-button-action important', type: 'button' }, _('Run network diagnostics'));
	controls.add(button);
	button.addEventListener('click', () => controls.run(async () => {
		table.hidden = true;
		setText(feedback, _('Testing...'), 'neutral');
		try {
			const result = await waitForProbe(runNetworkDiagnostics(), (L.env.rpctimeout || 20) * 1000);
			if (result?.timed_out) {
				setText(feedback, _('The request timed out. Try again.'), 'warning');
				return;
			}
			const checks = Array.isArray(result?.checks) ? result.checks.filter((row) => labels[row.id]) : [];
			if (!checks.length) {
				setText(feedback, probeError(result?.error), 'error');
				return;
			}
			const rows = checks.map((row) => {
				const [state, text] = states[row.state] || states.unknown;
				let reason = reasons[row.reason] || _('Unknown');
				if (row.reason === 'proxy_http_response')
					reason = reason.format(row.http_code);
				return E('tr', [
					E('th', { scope: 'row' }, labels[row.id]),
					E('td', [ E('strong', { class: 'sbp-status', 'data-state': state }, text) ]),
					E('td', [ reason ])
				]);
			});
			body.replaceChildren(...rows);
			table.hidden = false;
			if (checks.some((row) => row.state === 'fail'))
				setText(feedback, _('Some checks failed. See the details below.'), 'warning');
			else if (checks.some((row) => row.state !== 'pass' && row.state !== 'skip'))
				setText(feedback, _('Some results are unknown. See the details below.'), 'warning');
			else
				setText(feedback, _('All completed checks passed.'), 'success');
		} catch (error) {
			setText(feedback, probeError(), 'error');
		}
	}));
	return E('section', { class: 'sbp-section' }, [
		E('div', { class: 'sbp-toolbar' }, [ E('h3', _('Network diagnostics')), button ]),
		E('p', { class: 'sbp-meta' }, _('These checks run on the router. Test a new connection from an affected LAN device to verify transparent proxying on its path.')),
		feedback,
		table
	]);
}

function renderWebsiteChecks(controls) {
	const statusElements = new Map();
	const rows = connectionSites.map((site) => {
		const state = E('strong', { class: 'sbp-status' }, _('Not tested'));
		const latency = E('span', '–');
		statusElements.set(site.type, { state, latency });
		return E('tr', [
			E('th', { scope: 'row' }, [
				E('a', { href: site.url, title: site.url, target: '_blank', rel: 'noreferrer noopener' }, site.name)
			]),
			E('td', [ state ]),
			E('td', [ latency ])
		]);
	});
	const results = E('details', { class: 'sbp-disclosure' }, [
		E('summary', _('Website results')),
		resultTable([ _('Website'), _('Result'), _('Latency') ], E('tbody', rows))
	]);
	const feedback = E('p', { class: 'sbp-notice', role: 'status' });
	const button = E('button', { class: 'btn cbi-button cbi-button-action', type: 'button' }, _('Test all'));
	controls.add(button);
	button.addEventListener('click', () => controls.run(async () => {
		results.open = true;
		setText(feedback, _('Testing...'), 'neutral');
		for (const { state, latency } of statusElements.values()) {
			setText(state, _('Testing...'), 'neutral');
			setText(latency, '–');
		}

		let offset = 0, completionMessage;
		const completed = new Map();
		while (offset < connectionSites.length) {
			const result = await L.resolveDefault(waitForProbe(callConnectionCheck('all', offset), 12000),
				{ error: 'probe_failed' });
			if (!button.isConnected)
				return;
			if (Array.isArray(result?.results)) {
				for (const item of result.results) {
					const elements = statusElements.get(item.site);
					if (!elements || item.tested === false)
						continue;
					completed.set(item.site, !!item.result);
					if (item.result) {
						setText(elements.state, item.http_code ? _('HTTP %s').format(item.http_code) : _('Success'), 'success');
						if (Number.isFinite(item.latency_ms))
							setText(elements.latency, _('%s ms').format(item.latency_ms));
					} else {
						setText(elements.state, item.timed_out ? _('Timed out') : item.error ? _('Unknown') : _('Failed'),
							item.timed_out || item.error ? 'warning' : 'error');
					}
				}
			}
			if (result?.timed_out)
				completionMessage = _('The request timed out. Try again.');
			else if (result?.error)
				completionMessage = probeError(result.error);
			if (completionMessage || !Number.isInteger(result?.next_offset) || result.next_offset <= offset)
				break;
			offset = result.next_offset;
		}
		for (const [site, { state }] of statusElements)
			if (!completed.has(site))
				setText(state, _('No result'), 'neutral');

		const responses = Array.from(completed.values()).filter(Boolean).length;
		if (!completionMessage && completed.size !== connectionSites.length)
			completionMessage = probeError();
		setText(feedback, completionMessage ||
			_('%s of %s websites returned an HTTP response.').format(responses, connectionSites.length),
			completionMessage || responses !== connectionSites.length ? 'warning' : 'success');
	}));
	return E('section', { class: 'sbp-section' }, [
		E('div', { class: 'sbp-toolbar' }, [ E('h3', _('Website tests')), button ]),
		E('p', { class: 'sbp-meta' }, _('The router sends HTTPS requests through its local proxy. An HTTP error still shows that the site responded.')),
		feedback,
		results
	]);
}

function renderRuntimeLogs(readonly) {
	const sources = [
		{ id: 'sbproxy', label: _('SBProxy') },
		{ id: 'sing-box-c', label: _('sing-box Client'), section: 'config' },
		{ id: 'sing-box-s', label: _('sing-box Server'), section: 'server' }
	];
	const levels = {
		trace: _('Trace'), debug: _('Debug'), info: _('Info'), warn: _('Warn'),
		error: _('Error'), fatal: _('Fatal'), panic: _('Panic')
	};
	const interval = Math.max(10, L.env.pollinterval);
	const picker = E('select', { id: 'sbp-log-source', class: 'cbi-input-select' },
		sources.map(({ id, label }) => E('option', { value: id }, label)));
	const clear = E('button', { class: 'btn cbi-button cbi-button-negative', type: 'button' }, _('Clean log'));
	clear.disabled = readonly;
	const logs = E('details', { class: 'sbp-disclosure sbp-section' }, [
		E('summary', _('Logs')),
		E('div', { class: 'sbp-toolbar' }, [
			E('div', { class: 'sbp-field' }, [ E('label', { for: 'sbp-log-source' }, _('Log source')), picker ]),
			clear
		])
	]);
	for (const source of sources) {
		const output = E('pre', { class: 'sbp-output', tabindex: '0', 'aria-label': _('%s Log').format(source.label) }, _('Collecting data...'));
		const readError = E('p', { class: 'sbp-notice', role: 'status' });
		const actionMessage = E('p', { class: 'sbp-notice', role: 'status' });
		const panel = E('div', [ actionMessage, readError, output ]);
		Object.assign(source, { output, readError, actionMessage, panel, token: '' });
		panel.hidden = source !== sources[0];
		logs.appendChild(panel);
		if (!source.section)
			continue;

		const configured = uci.get('sbproxy', source.section, 'log_level');
		let saved = Object.prototype.hasOwnProperty.call(levels, configured) ? configured : 'warn';
		const id = 'sbp-log-level-' + source.id;
		const field = E('select', { id, class: 'cbi-input-select' },
			Object.entries(levels).map(([value, label]) => E('option', { value }, label)));
		field.value = saved;
		field.disabled = readonly || !uci.get('sbproxy', source.section);
		panel.prepend(E('div', { class: 'sbp-field' }, [ E('label', { for: id }, _('Log level')), field ]));
		field.addEventListener('change', async () => {
			if (field.disabled)
				return;
			field.disabled = true;
			setText(actionMessage, '');
			const desired = field.value;
			const previous = uci.get('sbproxy', source.section, 'log_level');
			try {
				uci.set('sbproxy', source.section, 'log_level', desired);
				await uci.save();
				saved = desired;
				ui.changes.apply(true);
			} catch (error) {
				uci.set('sbproxy', source.section, 'log_level', previous);
				setText(actionMessage, _('Unknown error: %s.').format(error), 'error');
			} finally {
				field.value = saved;
				field.disabled = false;
			}
		});
	}
	logs.appendChild(E('small', { class: 'sbp-meta' }, _('Refresh every %s seconds.').format(interval)));

	let active = sources[0], revision = 0;
	const visible = () => logs.isConnected && logs.open && !document.hidden;
	const refresh = async () => {
		if (!visible() || active.cleaning || active.pending)
			return;
		const source = active;
		const requested = revision;
		const current = () => visible() && source === active && requested === revision && !source.cleaning;
		source.pending = true;
		try {
			const result = await callLogTail(source.id, source.token);
			if (!current() || result?.busy)
				return;
			if (result?.unchanged)
				return;
			if (result?.missing) {
				source.token = '';
				setText(source.output, _('Log file does not exist.'));
			} else if (typeof result?.text === 'string' && result.token) {
				source.token = result.token;
				setText(source.output, result.text.trim() ? result.text : _('Log is empty.'));
			} else {
				throw new Error(result?.error || _('Failed'));
			}
			setText(source.readError, '', 'neutral');
		} catch (error) {
			if (current()) {
				source.token = '';
				setText(source.readError, _('Unknown error: %s.').format(error.message || error), 'error');
			}
		} finally {
			source.pending = false;
			if (visible() && source === active && requested !== revision && !source.cleaning)
				refresh();
		}
	};
	const visibilityChanged = () => {
		revision++;
		refresh();
	};
	const pollLogs = () => {
		if (!logs.isConnected)
			stopPolling();
		return refresh();
	};
	function stopPolling() {
		poll.remove(pollLogs);
		document.removeEventListener('visibilitychange', visibilityChanged);
	}
	picker.addEventListener('change', () => {
		active.panel.hidden = true;
		active = sources.find((source) => source.id === picker.value);
		active.panel.hidden = false;
		clear.disabled = readonly || !!active.cleaning;
		visibilityChanged();
	});
	logs.addEventListener('toggle', () => {
		visibilityChanged();
		if (logs.open && logs.isConnected) {
			poll.add(pollLogs, interval);
			document.addEventListener('visibilitychange', visibilityChanged);
		} else {
			stopPolling();
		}
	});

	clear.addEventListener('click', () => {
		if (clear.disabled)
			return;
		const source = active;
		const cancel = E('button', {
			class: 'btn cbi-button', type: 'button', 'data-modal-cancel': true,
			click: () => {
				ui.hideModal();
				clear.focus();
			}
		}, _('Cancel'));
		async function cleanLog() {
			ui.hideModal();
			revision++;
			source.cleaning = true;
			clear.disabled = true;
			picker.focus();
			setText(source.actionMessage, '');
			try {
				const result = await callLogClean(source.id);
				if (!result?.result)
					throw new Error(result?.error || _('Failed'));
				source.token = '';
				setText(source.output, _('Log is empty.'));
				setText(source.readError, '', 'neutral');
			} catch (error) {
				setText(source.actionMessage, _('Unknown error: %s.').format(error.message || error), 'error');
			} finally {
				source.cleaning = false;
				if (active === source)
					clear.disabled = false;
			}
		}
		// LuCI 23.05 clicks the first button inside .right when Escape is pressed.
		ui.showModal(_('Clean log'), [
			E('p', _('Clear the %s log?').format(source.label)),
			E('div', { class: 'right button-row' }, [
				cancel,
				' ',
				E('button', { class: 'btn cbi-button cbi-button-negative', type: 'button', click: cleanLog }, _('Clean log'))
			])
		], 'sbp-dialog');
		cancel.focus();
	});
	return logs;
}

return view.extend({
	load() {
		return L.resolveDefault(uci.load('sbproxy'), null);
	},

	render(config) {
		sbpUI.loadStyles();
		const controls = createProbeControls();
		const readonly = typeof L.hasViewPermission === 'function' && !L.hasViewPermission();
		return E('div', { class: 'sbp-page sbp-page--status' }, [
			E('h2', _('Service Status')),
			renderServiceStatus(config),
			renderNetworkDiagnostics(controls),
			renderWebsiteChecks(controls),
			renderRuntimeLogs(readonly),
			renderProbeSettings(controls, readonly)
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});

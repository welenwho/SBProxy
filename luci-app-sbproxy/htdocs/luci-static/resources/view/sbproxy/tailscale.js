/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2022-2025 ImmortalWrt.org
 */

'use strict';
'require dom';
'require form';
'require network';
'require poll';
'require rpc';
'require uci';
'require ui';
'require view';

'require sbproxy as sb';
'require sbproxy-ui as sbpUI';
'require tools.widgets as widgets';

const callTailscaleStatus = rpc.declare({
	object: 'luci.sbproxy',
	method: 'tailscale_status',
	expect: { '': {} }
});

const callTailscaleLogout = rpc.declare({
	object: 'luci.sbproxy',
	method: 'tailscale_logout',
	expect: { '': {} }
});

const callTailscalePeerDetails = rpc.declare({
	object: 'luci.sbproxy',
	method: 'tailscale_peer_details',
	params: [ 'target' ],
	expect: { '': {} }
});

const callTailscalePing = rpc.declare({
	object: 'luci.sbproxy',
	method: 'tailscale_ping',
	params: [ 'target' ],
	expect: { '': {} }
});

function ipv4Subnet(address) {
	const parts = (address || '').split('/');
	const cidr = Number(parts[1]);
	const octets = parts[0]?.split('.').map(Number);
	if (parts.length !== 2 || !Number.isInteger(cidr) || cidr < 1 || cidr >= 32 ||
	    octets?.length !== 4 || octets.some(octet => !Number.isInteger(octet) || octet < 0 || octet > 255))
		return null;

	const mask = (0xffffffff << (32 - cidr)) >>> 0;
	const numeric = octets.reduce((value, octet) => ((value << 8) | octet) >>> 0, 0);
	const subnet = (numeric & mask) >>> 0;
	return [ 24, 16, 8, 0 ].map(shift => (subnet >>> shift) & 255).join('.') + '/' + cidr;
}

async function getLocalAdvertiseSubnets() {
	const ignored = [ 'loopback', 'tailscale', 'sbproxy_ts' ];
	const networks = await network.getNetworks();
	const candidates = [], seen = new Set();

	for (const iface of networks) {
		const name = iface.getName();
		if (ignored.includes(name) || /^tailscale\d*$/.test(name) || /^singtun\d*$/.test(name))
			continue;
		for (const address of (iface.getIPAddrs() || [])) {
			const subnet = ipv4Subnet(address);
			if (!subnet || seen.has(subnet) || subnet.startsWith('127.') || subnet.startsWith('169.254.'))
				continue;
			seen.add(subnet);
			candidates.push({ value: subnet, network: name });
		}
	}
	return candidates;
}

function tailscaleStatusRow(label, value) {
	return E('tr', { 'class': 'tr' }, [
		E('td', { 'class': 'td left', 'width': '32%' }, label),
		E('td', { 'class': 'td left' }, value === undefined || value === null || value === '' ? '-' : value)
	]);
}

function tailscaleFacts(entries) {
	return E('dl', { 'class': 'sbp-management-facts' }, entries.flatMap(([label, value]) => [
		E('dt', {}, label),
		E('dd', {}, value == null || value === '' ? '-' : value)
	]));
}

function formatTailscaleBytes(value) {
	const bytes = Number(value);
	return Number.isFinite(bytes) && bytes >= 0 ? '%1024mB'.format(bytes) : '-';
}

function renderTailscaleRouteDiscovery(status) {
	if (status?.peer_routes_available === true)
		return E('span', { 'style': 'color:green' }, _('Available'));
	if (status?.peer_routes_available === false)
		return E('span', {
			'style': 'color:orange'
		}, _('Unavailable; configured routes are kept'));
	return '-';
}

function formatTailscaleBackendState(status) {
	const backendState = status?.backend_state;
	if (!backendState)
		return status?.enabled ? _('Not running') : _('Disabled');
	switch (backendState) {
	case 'Running':
		return status.running ? _('Connected') : _('Not running');
	case 'NeedsLogin':
	case 'NoState':
		return _('Not logged in');
	case 'NeedsMachineAuth':
		return _('Waiting for machine approval');
	case 'Disabled':
		return _('Disabled');
	default:
		return backendState;
	}
}

function resolveTailscaleStatus(timeout = 800, fallback = {}) {
	let timer;
	return Promise.race([
		callTailscaleStatus(),
		new Promise(resolve => {
			timer = window.setTimeout(() => resolve(fallback), timeout);
		})
	]).finally(() => window.clearTimeout(timer));
}

function tailscaleStateLabel(state, detail) {
	const colours = { healthy: 'green', warning: 'orange', error: 'red' };
	const labels = { healthy: _('Healthy'), warning: _('Warning'), error: _('Error') };
	return E('span', { 'style': `color:${colours[state]}`, 'title': detail || '' }, labels[state]);
}

function renderTailscaleNodeOverview(status, configuredAdvertiseRoutes) {
	const selectedExitNode = (status?.exit_nodes || []).find(node => node.selected);
	const self = status?.self || {};
	return E('table', { 'class': 'table' }, [
		tailscaleStatusRow(_('Hostname'), self.host_name),
		tailscaleStatusRow(_('DNS Name'), self.dns_name),
		tailscaleStatusRow(_('Operating System'), self.os),
		tailscaleStatusRow(_('Stable ID'), self.stable_id),
		tailscaleStatusRow(_('Key Expiry'), self.key_expiry || _('No expiry reported')),
		tailscaleStatusRow(_('Advertised Routes'), configuredAdvertiseRoutes.length ? configuredAdvertiseRoutes.join(', ') : _('None')),
		tailscaleStatusRow(_('Exit Node Offered'), self.exit_node === 'offered' ? _('Yes') : (self.exit_node || _('No'))),
		tailscaleStatusRow(_('Exit Node in Use'), selectedExitNode ?
			`${selectedExitNode.name} (${selectedExitNode.address})` : _('None'))
	]);
}

function renderTailscaleHealth(status) {
	const interfaceStatus = status?.interface || {};
	const routing = status?.system_routing || {};
	const addressReady = (interfaceStatus.ipv4 || []).length > 0 || (interfaceStatus.ipv6 || []).length > 0;
	const checks = [
		{
			label: _('Embedded backend'),
			state: status?.running ? 'healthy' : 'error',
			detail: formatTailscaleBackendState(status)
		},
		{
			label: _('Tailnet account'),
			state: status?.network_name ? 'healthy' : 'warning',
			detail: status?.network_name || _('No logged-in account detected')
		},
		{
			label: _('System interface'),
			state: interfaceStatus.present && interfaceStatus.up && addressReady ? 'healthy' : 'error',
			detail: interfaceStatus.present ?
				(interfaceStatus.up ? (addressReady ? _('Interface and addresses are ready') : _('Interface has no Tailscale address')) : _('Present but down')) :
				_('Interface is missing')
		},
		{
			label: _('Peer status API'),
			state: status?.peers_available === true ? 'healthy' : 'warning',
			detail: status?.peers_available === true ? _('%d nodes detected').format((status.peers || []).length) :
				(_('Peer status is unavailable'))
		},
		{
			label: _('Peer route API'),
			state: status?.peer_routes_available === true ? 'healthy' : 'warning',
			detail: status?.peer_routes_available === true ? _('%d routes advertised by peers').format((status.peer_routes || []).length) :
				(_('Peer route status is unavailable'))
		},
		{
			label: _('System policy routing'),
			state: routing.available && (routing.rules || []).length > 0 ? 'healthy' : 'warning',
			detail: routing.available ? _('%d table 52 rules installed').format((routing.rules || []).length) : _('Unable to inspect system routing')
		}
	];
	return E('table', { 'class': 'table' }, [
		E('tr', { 'class': 'tr table-titles' }, [
			E('th', { 'class': 'th' }, _('Check')),
			E('th', { 'class': 'th' }, _('State')),
			E('th', { 'class': 'th' }, _('Details'))
		]),
		...checks.map(check => E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td' }, check.label),
			E('td', { 'class': 'td' }, tailscaleStateLabel(check.state, check.detail)),
			E('td', { 'class': 'td' }, check.detail)
		]))
	]);
}

function renderTailscaleInterface(status) {
	const interfaceStatus = status?.interface || {};
	const interfaceState = interfaceStatus.present ?
		(interfaceStatus.up ? _('Available') : _('Present but down')) : _('Unavailable');
	return E('table', { 'class': 'table' }, [
		tailscaleStatusRow(_('System interface'), interfaceStatus.name),
		tailscaleStatusRow(_('Interface Management'), _('Managed by sing-box')),
		tailscaleStatusRow(_('Interface State'), interfaceState),
		tailscaleStatusRow(_('Tailscale IPv4'), (interfaceStatus.ipv4 || []).join(', ')),
		tailscaleStatusRow(_('Tailscale IPv6'), (interfaceStatus.ipv6 || []).join(', ')),
		tailscaleStatusRow(_('Interface MTU'), interfaceStatus.mtu),
		tailscaleStatusRow(_('Received / Sent'), `${formatTailscaleBytes(interfaceStatus.rx_bytes)} / ${formatTailscaleBytes(interfaceStatus.tx_bytes)}`)
	]);
}

function renderTailscaleRoutes(status, configuredPeerRoutes, acceptRoutes) {
	const systemRouting = status?.system_routing || {};
	const systemRoutes = systemRouting.routes || [];
	const interfaceName = status?.interface?.name;
	const peerRoutes = status?.peer_routes || [];
	const routeRows = [
		E('tr', { 'class': 'tr table-titles' }, [
			E('th', { 'class': 'th' }, _('Route')),
			E('th', { 'class': 'th' }, _('Peer')),
			E('th', { 'class': 'th' }, _('Peer State')),
			E('th', { 'class': 'th' }, _('System State'))
		])
	];
	for (const route of peerRoutes) {
		const configured = acceptRoutes && configuredPeerRoutes.includes(route.route);
		const installed = systemRoutes.some(entry => entry.destination === route.route && entry.device === interfaceName);
		routeRows.push(E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td' }, route.route),
			E('td', { 'class': 'td' }, route.name || route.address),
			E('td', { 'class': 'td' }, route.online ? _('Online') : _('Offline')),
			E('td', { 'class': 'td' }, installed ? E('span', { 'style': 'color:green' }, _('Installed')) :
				(configured ? E('span', { 'style': 'color:orange' }, _('Configured but not installed')) : _('Not selected')))
		]));
	}
	if (!peerRoutes.length)
		routeRows.push(E('tr', { 'class': 'tr' }, E('td', { 'class': 'td', 'colspan': 4 }, _('No peer routes advertised.'))));

	const systemRows = [
		E('tr', { 'class': 'tr table-titles' }, [
			E('th', { 'class': 'th' }, _('Family')),
			E('th', { 'class': 'th' }, _('Destination')),
			E('th', { 'class': 'th' }, _('Interface')),
			E('th', { 'class': 'th' }, _('Gateway'))
		])
	];
	for (const route of systemRoutes)
		systemRows.push(E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td' }, route.family),
			E('td', { 'class': 'td' }, route.destination),
			E('td', { 'class': 'td' }, route.device || '-'),
			E('td', { 'class': 'td' }, route.gateway || '-')
		]));
	if (!systemRoutes.length)
		systemRows.push(E('tr', { 'class': 'tr' }, E('td', { 'class': 'td', 'colspan': 4 }, _('No routes installed in table 52.'))));

	return E('div', {}, [
		E('table', { 'class': 'table' }, [
			tailscaleStatusRow(_('Peer Route Discovery'), renderTailscaleRouteDiscovery(status)),
			tailscaleStatusRow(_('Accept Routes'), acceptRoutes ? _('Enabled') : _('Disabled')),
			tailscaleStatusRow(_('Policy Rules'), _('%d table 52 rules').format((systemRouting.rules || []).length))
		]),
		E('h4', {}, _('Routes Advertised by Peers')),
		E('div', { 'class': 'sbp-management-table' }, E('table', { 'class': 'table' }, routeRows)),
		E('h4', {}, _('Installed System Routes')),
		E('div', { 'class': 'sbp-management-table' }, E('table', { 'class': 'table' }, systemRows))
	]);
}

function renderPeerDetails(peer) {
	const details = tailscaleFacts([
		[ _('DNS Name'), peer.dns_name ],
		[ _('User'), peer.user ],
		[ _('Operating System'), peer.os ],
		[ _('Stable ID'), peer.stable_id ],
		[ _('Key Expired'), peer.expired ? _('Yes') : _('No') ],
		[ _('Key Expiry'), peer.key_expiry || _('No expiry reported') ],
		[ _('Last Seen'), peer.last_seen ],
		[ _('Exit Node'), peer.exit_node === 'offered' ? _('Available') : peer.exit_node ],
		[ _('Received / Sent'), `${formatTailscaleBytes(peer.rx_bytes)} / ${formatTailscaleBytes(peer.tx_bytes)}` ]
	]);
	return E([], [
		tailscaleFacts([
			[ _('Tailscale Addresses'), (peer.ips || []).join(', ') ],
			[ _('State'), peer.online ? (peer.active ? _('Active') : _('Online')) : _('Offline') ]
		]),
		disclosure(_('Diagnostics'), details)
	]);
}

function disclosure(title, content, attrs) {
	return E('details', { 'class': 'sbp-disclosure', ...attrs }, [
		E('summary', {}, title), content
	]);
}

function actions(children) {
	return E('div', { 'class': 'right sbp-actions sbp-management-actions' }, children);
}

function button(label, click, style) {
	return E('button', { 'type': 'button', 'class': 'btn cbi-button' + (style ? ' ' + style : ''), click }, label);
}

function showTailscalePeerDetails(peer, opener, canWrite) {
	const content = E('div', { 'role': 'status' });
	const output = E('div', { 'role': 'status' });
	const close = button(_('Close'), () => {
		ui.hideModal();
		const replacement = Array.from(document.querySelectorAll('#tailscale_status [data-peer-address]'))
			.find(control => control.dataset.peerAddress === peer.address);
		(opener.isConnected ? opener : replacement || document.querySelector('#tailscale_status strong[role="status"]'))?.focus();
	});
	const retry = button(_('Retry'), load);
	const test = button(_('Test Path'), async () => {
		if (test.disabled) return;
		close.focus();
		test.disabled = true;
		dom.content(output, _('Testing…'));
		const result = await L.resolveDefault(callTailscalePing(peer.address), { code: 1 });
		if (output.isConnected)
			dom.content(output, E('pre', {}, (result.output ||
				(result.code === 0 ? _('Peer is reachable.') : _('Peer test failed.'))).trim()));
		test.disabled = false;
	});

	async function load() {
		if (retry.disabled) return;
		if (document.activeElement === retry) close.focus();
		retry.disabled = retry.hidden = true;
		dom.content(content, _('Loading'));
		const result = await L.resolveDefault(callTailscalePeerDetails(peer.address), {});
		retry.disabled = false;
		if (!content.isConnected) return;
		if (result.code === 0 && result.peer) {
			dom.content(content, renderPeerDetails(result.peer));
		} else {
			dom.content(content, _('Unable to read peer details.'));
			retry.hidden = false;
		}
	}

	close.setAttribute('data-modal-cancel', '');
	// LuCI 23.05 clicks the first button inside .right when Escape is pressed.
	ui.showModal(_('Peer Details'), [
		E('p', {}, E('strong', {}, peer.host_name || peer.dns_name || peer.address)),
		actions([close, retry, canWrite ? test : null].filter(Boolean)), output, content
	], 'sbp-management-modal', 'sbp-dialog');
	close.focus();
	load();
}

function renderTailscalePeers(status, canWrite) {
	if (!status)
		return E('p', { 'class': 'sbp-meta' }, _('Loading'));
	if (!status.running || status.peers_available !== true)
		return E('p', { 'class': 'sbp-meta' }, _('Peer status is unavailable'));
	const peers = (status.peers || []).filter(peer => !peer.self).sort((a, b) =>
		Number(!!b.online) - Number(!!a.online) || (a.dns_name || '').localeCompare(b.dns_name || ''));
	if (!peers.length)
		return E('p', { 'class': 'sbp-meta' }, _('No peers found.'));

	return E('ul', { 'class': 'sbp-list sbp-management-list', 'role': 'list' }, peers.map(peer => {
		const name = peer.host_name || peer.dns_name || peer.address || '-';
		const details = button(_('Details'), () => showTailscalePeerDetails(peer, details, canWrite));
		details.setAttribute('aria-label', _('%s — %s').format(name, _('Details')));
		details.dataset.peerAddress = peer.address || '';
		return E('li', { 'class': 'sbp-management-row sbp-tailscale-peer' }, [
			E('div', {}, [
				E('strong', { 'class': 'sbp-tailscale-peer-name' }, name),
				E('div', { 'class': 'sbp-meta' }, [
					peer.online ? _('Online') : _('Offline'), peer.address ? ' · ' + peer.address : ''
				])
			]),
			peer.address ? actions(details) : null
		].filter(Boolean));
	}));
}

function tailscaleDashboard(config, canWrite, refresh) {
	const state = E('strong', { 'role': 'status', 'tabindex': '-1' });
	const address = E('div', { 'class': 'sbp-meta' });
	const account = E('div', { 'class': 'sbp-actions sbp-management-actions' });
	const notice = E('div', { 'role': 'status', 'class': 'sbp-notice sbp-management-message' });
	const peers = E('div');
	const peerSection = E('section', { 'class': 'sbp-section' }, [
		E('div', { 'class': 'sbp-toolbar' }, [
			E('h3', {}, _('Peers')), E('a', { 'href': '#tailscale-settings' }, _('Settings'))
		]),
		peers
	]);
	const diagnosticContent = E('div');
	const diagnostic = disclosure(_('Diagnostics'), diagnosticContent);
	let latest = null, stale = false, awaitingLogout = false;
	let accountKey, peerKey;

	function confirmLogout(opener) {
		if (awaitingLogout || stale || latest?.backend_state !== 'Running') return;
		const message = E('p', { 'role': 'status' });
		const cancel = button(_('Cancel'), () => {
			ui.hideModal();
			opener.focus();
		});
		const confirm = button(_('Log out'), async () => {
			if (confirm.disabled) return;
			message.tabIndex = -1;
			message.focus();
			confirm.disabled = cancel.disabled = true;
			dom.content(message, _('Logging out…'));
			const result = await L.resolveDefault(callTailscaleLogout(), {});
			if (result.code === 0) {
				awaitingLogout = true;
				latest = null;
				paint();
				ui.hideModal();
				state.focus();
				refresh();
			} else {
				dom.content(message, _('Logout failed.'));
				confirm.disabled = cancel.disabled = false;
				cancel.focus();
			}
		}, 'cbi-button-negative');
		cancel.setAttribute('data-modal-cancel', '');
		ui.showModal(_('Log out'), [
			E('p', {}, _('Logging out disconnects this device from the Tailnet. Sign in again to restore access.')),
			message, actions([cancel, confirm])
		], 'sbp-management-modal', 'sbp-dialog');
		cancel.focus();
	}

	function paintAccount(status) {
		const key = JSON.stringify([status?.backend_state, status?.running, status?.self?.user, status?.network_name, status?.auth_url]);
		if (accountKey === key) return;
		accountKey = key;
		const focused = account.contains(document.activeElement);
		const controls = [];
		if (status?.running) {
			controls.push(E('a', {
				'href': 'https://login.tailscale.com/admin/machines', 'target': '_blank', 'rel': 'noreferrer noopener'
			}, status.self?.user || status.network_name || _('Manage devices')));
			if (canWrite) {
				const logout = button(_('Log out'), () => confirmLogout(logout), 'cbi-button-negative');
				controls.push(logout);
			}
		} else if (status?.backend_state === 'NeedsLogin' && canWrite &&
		    status.auth_url && /^https?:\/\//i.test(status.auth_url)) {
			controls.push(E('a', {
				'class': 'btn cbi-button cbi-button-action important',
				'href': status.auth_url, 'target': '_blank', 'rel': 'noreferrer noopener'
			}, _('Open login page')));
		}
		dom.content(account, controls);
		if (focused) (controls[0] || state).focus();
	}

	function paint() {
		const stateText = stale ? _('Unable to refresh Tailscale status.') :
			latest ? formatTailscaleBackendState(latest) : _('Loading');
		if (state.textContent !== stateText)
			dom.content(state, stateText);
		const ips = (latest?.self?.ips || []).length ? latest.self.ips :
			[ ...(latest?.interface?.ipv4 || []), ...(latest?.interface?.ipv6 || []) ];
		const addresses = stale || !latest?.running ? '' : ips.join(' · ');
		if (address.textContent !== addresses)
			dom.content(address, addresses);
		let hint = '';
		if (!stale && latest?.enabled) {
			if (latest.code !== 0)
				hint = _('Waiting for the embedded backend...');
			else if (latest.backend_state === 'NeedsLogin' && !latest.auth_url)
				hint = _('Waiting for login URL');
			else if (latest.running && (!latest.interface?.present || !latest.interface?.up ||
			    !ips.length || latest.peer_routes_available === false || latest.peers_available === false))
				hint = _('Check Tailscale diagnostics.');
		}
		if (notice.textContent !== hint)
			dom.content(notice, hint);
		paintAccount(stale ? null : latest);
		peerSection.hidden = !latest?.running;
		const key = JSON.stringify([stale, !!latest, latest?.running, latest?.peers_available, latest?.peers]);
		if (peerKey !== key && (stale || !latest?.running || !peers.contains(document.activeElement))) {
			peerKey = key;
			const focused = peers.contains(document.activeElement);
			dom.content(peers, stale ? E('p', { 'class': 'sbp-meta' }, _('Peer status is unavailable')) :
				renderTailscalePeers(latest, canWrite));
			if (focused) state.focus();
		}

		diagnostic.hidden = stale || !latest?.enabled;
		if (diagnostic.open && !diagnostic.hidden)
			dom.content(diagnosticContent, [
				E('h4', {}, _('Node Overview')), renderTailscaleNodeOverview(latest, config.advertise),
				E('h4', {}, _('Health Status')), E('div', { 'class': 'sbp-management-table' }, renderTailscaleHealth(latest)),
				E('h4', {}, _('Interface')), renderTailscaleInterface(latest),
				E('h4', {}, _('Route Status')), renderTailscaleRoutes(latest, config.peer, config.accept)
			]);
	}

	peers.addEventListener('focusout', () => queueMicrotask(paint));
	diagnostic.addEventListener('toggle', paint);
	paint();
	return {
		node: E('div', { 'id': 'tailscale_status' }, [
			E('section', { 'class': 'sbp-section sbp-summary' }, [
				E('div', { 'class': 'sbp-toolbar' }, [
					E('div', {}, [state, address]), account
				]),
				notice
			]),
			peerSection, diagnostic
		]),
		update(status, unavailable = false) {
			if (status && (!awaitingLogout || status.backend_state !== 'Running')) {
				latest = status;
				awaitingLogout = false;
			}
			stale = unavailable;
			paint();
		}
	};
}


return view.extend({
	load() {
		return Promise.all([
			uci.load('sbproxy'),
			sb.getBuiltinFeatures(),
			L.resolveDefault(uci.load('tailscale'), null),
			L.resolveDefault(resolveTailscaleStatus(800, null), null),
			L.resolveDefault(getLocalAdvertiseSubnets(), [])
		]);
	},

	render(data) {
		sbpUI.loadStyles('sbproxy-management');
		let m, s, o, subnetRouteOption, advertiseRouteOption, exitNodeOption;
		const features = data[1];
		const tailscaleStatus = data[3] || {};
		let standaloneInstalled = tailscaleStatus.standalone_installed === true;
		const configuredExitNode = uci.get(data[0], 'tailscale', 'exit_node') || '';
		const configuredPeerRoutes = L.toArray(uci.get(data[0], 'tailscale', 'subnet_routes'));
		const configuredAdvertiseRoutes = L.toArray(uci.get(data[0], 'tailscale', 'advertise_routes'));
		const acceptRoutes = uci.get(data[0], 'tailscale', 'accept_routes') === '1';
		const localAdvertiseSubnets = data[4] || [];

		m = new form.Map('sbproxy');

		s = m.section(form.NamedSection, 'tailscale', 'sbproxy');
		s.hidetitle = true;
		s.tab('general', _('General Settings'));
		s.tab('routing', _('Routing Settings'));
		s.tab('dns', _('DNS Settings'));
		s.tab('security', _('Security'));
		s.tab('relay', _('Peer Relay'));
		s.tab('derp', _('DERP Server'));
		s.tab('authentication', _('Authentication'));
		s.tab('advanced', _('Extra Settings'),
			_('tailscale0 is the standard Tailscale kernel device; sbproxy_ts is the OpenWrt logical interface used by netifd and firewall integration.'));

		const settingsGroups = s.tabs;
		const openedGroups = new Set();
		s.renderUCISection = async function(sectionId) {
			const groups = await Promise.all(settingsGroups.map(async ({ name, title, description }) => {
				const content = await this.renderOptions(name, sectionId);
				if (name === 'general') return content;
				return createGroup(name, title, E('div', {}, [
					description ? E('p', { 'class': 'cbi-section-descr' }, description) : null, content
				].filter(Boolean)));
			}));
			return E([], [
				groups[0], groups[1], groups[2],
				createGroup('more', _('Advanced Settings'), E('div', {}, groups.slice(3)))
			]);
		};

		function createGroup(name, title, content) {
			const group = disclosure(title, content, { 'open': openedGroups.has(name) || null });
			group.addEventListener('toggle', () => {
				if (group.open) openedGroups.add(name);
				else openedGroups.delete(name);
			});
			return group;
		}

		const save = m.save.bind(m);
		m.save = (...args) => save(...args).catch(error => {
			for (const option of s.children) {
				if (!option.isActive('tailscale') || option.isValid('tailscale')) continue;
				const field = m.findElement('data-field', option.cbid('tailscale'));
				for (let group = field?.closest('details'); group; group = group.parentElement.closest('details'))
					group.open = true;
			}
			throw error;
		});


		o = s.taboption('general', form.Flag, 'enabled', _('Enable embedded Tailscale'),
			_('Runs Tailscale inside the SBProxy sing-box process. It can run without a proxy node; the independent Tailscale service must be disabled first.'));
		o.default = o.disabled;
		o.rmempty = false;
		o.validate = function(sectionId, value) {
			if (value !== '1')
				return true;
			if (!features.with_tailscale)
				return _('The installed sing-box build does not include Tailscale support.');
			if (standaloneInstalled && uci.get('tailscale', 'settings', 'enabled') === '1')
				return _('Disable the independent Tailscale service before enabling the embedded backend.');
			return true;
		};

		o = s.taboption('general', form.Value, 'hostname', _('Device name'));
		o.depends('enabled', '1');
		o.rmempty = true;

		o = s.taboption('routing', form.Flag, 'accept_routes', _('Accept routes'));
		o.default = o.disabled;
		o.depends('enabled', '1');
		o.rmempty = false;

		subnetRouteOption = s.taboption('routing', sb.CBIStaticList, 'subnet_routes', _('Static peer routes'),
			_('Select subnets advertised by peers after login. Custom CIDR values remain supported.'));
		/* Keep the dynamic-list combobox alive even when the initial status RPC
		 * times out before it can return peer routes. */
		subnetRouteOption.value('-', _('Enter a custom CIDR'));
		const peerRouteValues = [];
		for (const route of (tailscaleStatus.peer_routes || [])) {
			if (!route.route || peerRouteValues.includes(route.route))
				continue;
			peerRouteValues.push(route.route);
			subnetRouteOption.value(route.route, route.route);
		}
		for (const route of configuredPeerRoutes) {
			if (!peerRouteValues.includes(route)) {
				peerRouteValues.push(route);
				subnetRouteOption.value(route, route);
			}
		}
		subnetRouteOption.datatype = 'or(cidr4,cidr6)';
		subnetRouteOption.validate = function(sectionId, value) {
			return !value.endsWith('/0') || _('The default route must be configured as an exit node.');
		};
		subnetRouteOption.depends({ enabled: '1', accept_routes: '1' });
		subnetRouteOption.rmempty = true;

		function getTailscaleWidget(option) {
			if (typeof option?.getUIElement !== 'function')
				return null;
			try {
				return option.getUIElement('tailscale');
			} catch (e) {
				return null;
			}
		}

		function addPeerRouteChoices(status) {
			const values = [], labels = {};
			for (const route of (status?.peer_routes || [])) {
				if (!route.route || peerRouteValues.includes(route.route))
					continue;
				values.push(route.route);
				labels[route.route] = route.route;
			}
			if (!values.length)
				return;

			const widget = getTailscaleWidget(subnetRouteOption);
			if (!widget || typeof widget.addChoices !== 'function')
				return;
			for (const value of values) {
				peerRouteValues.push(value);
				subnetRouteOption.value(value, labels[value]);
			}
			widget.addChoices(values, labels);
		}

		advertiseRouteOption = s.taboption('routing', sb.CBIStaticList, 'advertise_routes', _('Advertise subnets'),
			_('Select local interface subnets to publish. Custom CIDR values remain supported.'));
		/* Keep this list upgradeable when an interface appears after the page was
		 * opened, while retaining the free-form CIDR fallback. */
		advertiseRouteOption.value('-', _('Enter a custom CIDR'));
		const advertiseRouteValues = [];
		for (const route of localAdvertiseSubnets) {
			if (!route.value || advertiseRouteValues.includes(route.value))
				continue;
			advertiseRouteValues.push(route.value);
			advertiseRouteOption.value(route.value, route.value);
		}
		for (const route of configuredAdvertiseRoutes) {
			if (!advertiseRouteValues.includes(route)) {
				advertiseRouteValues.push(route);
				advertiseRouteOption.value(route, route);
			}
		}
		advertiseRouteOption.datatype = 'or(cidr4,cidr6)';
		advertiseRouteOption.depends('enabled', '1');
		advertiseRouteOption.rmempty = true;

		function addAdvertiseRouteChoices(routes) {
			const values = [], labels = {};
			for (const route of (routes || [])) {
				if (!route?.value || advertiseRouteValues.includes(route.value))
					continue;
				values.push(route.value);
				labels[route.value] = route.value;
			}
			if (!values.length)
				return;

			const widget = getTailscaleWidget(advertiseRouteOption);
			if (!widget || typeof widget.addChoices !== 'function')
				return;
			for (const value of values) {
				advertiseRouteValues.push(value);
				advertiseRouteOption.value(value, labels[value]);
			}
			widget.addChoices(values, labels);
		}

		function refreshAdvertiseRouteChoices() {
			return getLocalAdvertiseSubnets().then(addAdvertiseRouteChoices).catch(() => undefined);
		}

		o = s.taboption('routing', form.Flag, 'advertise_exit_node', _('Advertise exit node'));
		o.default = o.disabled;
		o.depends('enabled', '1');
		o.rmempty = false;

		o = s.taboption('routing', form.Flag, 'disable_snat_subnet_routes', _('Preserve subnet source addresses'),
			_('Disable SNAT for traffic forwarded from Tailscale. LAN devices must have a return route to the Tailnet address ranges.'));
		o.default = o.disabled;
		o.depends({ enabled: '1', advertise_exit_node: '0' });
		o.rmempty = false;

		o = s.taboption('routing', form.ListValue, 'exit_node', _('Use exit node'),
			_('Select an online Tailscale exit node.'));
		exitNodeOption = o;
		o.value('', _('None'));
		const exitNodeValues = [];
		for (const node of (tailscaleStatus.exit_nodes || [])) {
			if (!node.address || (!node.online && !node.selected) || exitNodeValues.includes(node.address))
				continue;
			exitNodeValues.push(node.address);
			o.value(node.address, (node.name || node.address) + ' (' + node.address + ')');
		}
		if (configuredExitNode && !exitNodeValues.includes(configuredExitNode)) {
			exitNodeValues.push(configuredExitNode);
			o.value(configuredExitNode, configuredExitNode + ' (' + _('offline or unavailable') + ')');
		}
		function addExitNodeChoices(status) {
			const widget = getTailscaleWidget(exitNodeOption);
			const select = widget?.node?.querySelector('select');
			if (!select)
				return;

			const options = {};
			select.querySelectorAll('option').forEach((option) => {
				options[option.value] = option;
			});
			for (const node of (status?.exit_nodes || [])) {
				if (!node.address || (!node.online && !node.selected))
					continue;
				const label = (node.name || node.address) + ' (' + node.address + ')';
				if (options[node.address])
					options[node.address].textContent = label;
				else {
					options[node.address] = E('option', { value: node.address }, label);
					select.appendChild(options[node.address]);
				}
				if (!exitNodeValues.includes(node.address)) {
					exitNodeValues.push(node.address);
					exitNodeOption.value(node.address, label);
				}
			}
			if (configuredExitNode && !options[configuredExitNode]) {
				select.appendChild(E('option', {
					value: configuredExitNode
				}, configuredExitNode + ' (' + _('offline or unavailable') + ')'));
				exitNodeValues.push(configuredExitNode);
			}
		}
		o.depends({ enabled: '1', advertise_exit_node: '0' });
		o.default = '';
		o.rmempty = true;

		o = s.taboption('routing', form.Flag, 'exit_node_allow_lan_access', _('Allow LAN access with exit node'),
			_('Keep direct access to local LAN subnets while using an exit node.'));
		o.default = o.disabled;
		o.depends({ enabled: '1', advertise_exit_node: '0', exit_node: /.+/ });
		o.rmempty = false;

		o = s.taboption('routing', form.MultiValue, 'access', _('OpenWrt forwarding'));
		o.value('ts_ac_lan', _('Tailscale access LAN'));
		o.value('ts_ac_wan', _('Tailscale access WAN'));
		o.value('lan_ac_ts', _('LAN access Tailscale'));
		o.value('wan_ac_ts', _('WAN access Tailscale'));
		o.depends('enabled', '1');
		o.rmempty = true;

		o = s.taboption('dns', form.Flag, 'magic_dns', _('Forward MagicDNS'),
			_('Forward Tailnet DNS names through the sing-box Tailscale DNS transport without replacing OpenWrt system DNS.'));
		o.default = o.enabled;
		o.depends('enabled', '1');
		o.rmempty = false;

		o = s.taboption('dns', form.Flag, 'accept_search_domain', _('Accept search domain'));
		o.default = o.enabled;
		o.depends({ enabled: '1', magic_dns: '1' });
		o.rmempty = false;

		o = s.taboption('security', form.Flag, 'ssh_server', _('Tailscale SSH'));
		o.default = o.disabled;
		o.depends('enabled', '1');
		o.rmempty = false;

		o = s.taboption('security', form.Flag, 'ssh_disable_pty', _('Disable SSH PTY'));
		o.default = o.disabled;
		o.depends({ enabled: '1', ssh_server: '1' });
		o.rmempty = false;

		o = s.taboption('security', form.Flag, 'ssh_disable_sftp', _('Disable SFTP'));
		o.default = o.disabled;
		o.depends({ enabled: '1', ssh_server: '1' });
		o.rmempty = false;

		o = s.taboption('security', form.Flag, 'ssh_disable_forwarding', _('Disable SSH forwarding'));
		o.default = o.disabled;
		o.depends({ enabled: '1', ssh_server: '1' });
		o.rmempty = false;

		o = s.taboption('security', form.Flag, 'taildrop_enabled', _('Taildrop'));
		o.default = o.disabled;
		o.depends('enabled', '1');
		o.rmempty = false;

		o = s.taboption('security', form.Value, 'taildrop_directory', _('Taildrop directory'));
		o.default = '/etc/sbproxy/tailscale/Taildrop';
		o.depends({ enabled: '1', taildrop_enabled: '1' });
		o.rmempty = false;
		o.validate = function(sectionId, value) {
			return value?.startsWith('/') ? true : _('Expecting: %s').format(_('absolute path'));
		};

		o = s.taboption('relay', form.Flag, 'relay_server_enabled', _('Enable peer relay'));
		o.default = o.disabled;
		o.depends('enabled', '1');
		o.rmempty = false;

		o = s.taboption('relay', form.Value, 'relay_server_port', _('Peer relay UDP port'),
			_('0 picks a random port, which cannot be opened in the firewall or forwarded. Use a fixed port such as 40000 for a reachable relay.'));
		o.default = '0';
		o.datatype = 'range(0,65535)';
		o.depends({ enabled: '1', relay_server_enabled: '1' });
		o.rmempty = false;

		o = s.taboption('relay', form.Flag, 'relay_server_firewall', _('Open peer relay firewall port'),
			_('Accept the configured peer relay UDP port from all firewall zones. Only applies to a fixed port.'));
		o.default = o.enabled;
		o.depends({ enabled: '1', relay_server_enabled: '1' });
		o.rmempty = false;

		o = s.taboption('relay', form.DynamicList, 'relay_server_static_endpoints', _('Static relay endpoints'));
		o.placeholder = '192.0.2.1:40000';
		o.depends({ enabled: '1', relay_server_enabled: '1' });
		o.rmempty = true;

		o = s.taboption('derp', form.Flag, 'derp_server_enabled', _('Enable DERP server'),
			_('Run a complete TLS-protected DERP and optional STUN server inside sing-box. Add this server to the Tailnet DERP map in Tailscale Access Controls before clients can use it.'));
		o.default = o.disabled;
		o.depends('enabled', '1');
		o.rmempty = false;

		o = s.taboption('derp', form.Value, 'derp_listen', _('DERP listen address'));
		o.default = '::';
		o.datatype = 'ipaddr';
		o.depends({ enabled: '1', derp_server_enabled: '1' });
		o.rmempty = false;

		o = s.taboption('derp', form.Value, 'derp_port', _('DERP HTTPS port'),
			_('Defaults to 8443 to avoid the LuCI HTTPS listener. Publish this exact port in the Tailnet DERP map, or forward an external port to it.'));
		o.default = '8443';
		o.datatype = 'port';
		o.depends({ enabled: '1', derp_server_enabled: '1' });
		o.rmempty = false;

		o = s.taboption('derp', form.Flag, 'derp_firewall', _('Open DERP firewall ports'),
			_('Accept the configured DERP TCP port and STUN UDP port from all firewall zones. Only enable this for an intentionally public server.'));
		o.default = o.enabled;
		o.depends({ enabled: '1', derp_server_enabled: '1' });
		o.rmempty = false;

		o = s.taboption('derp', form.Value, 'derp_config_path', _('DERP identity path'),
			_('The DERP node private identity is generated automatically when this file does not exist.'));
		o.default = '/etc/sbproxy/tailscale/derp.json';
		o.depends({ enabled: '1', derp_server_enabled: '1' });
		o.rmempty = false;
		o.validate = function(sectionId, value) {
			return value?.startsWith('/') ? true : _('Expecting: %s').format(_('absolute path'));
		};

		o = s.taboption('derp', form.Flag, 'derp_verify_tailscale', _('Verify Tailnet clients'),
			_('Authorize DERP clients through the embedded Tailscale endpoint.'));
		o.default = o.enabled;
		o.depends({ enabled: '1', derp_server_enabled: '1' });
		o.rmempty = false;

		o = s.taboption('derp', form.DynamicList, 'derp_verify_url', _('Additional client verification URLs'));
		o.depends({ enabled: '1', derp_server_enabled: '1' });
		o.rmempty = true;
		o.validate = function(sectionId, value) {
			if (!value)
				return true;
			try {
				const url = new URL(value);
				return [ 'http:', 'https:' ].includes(url.protocol) && !!url.hostname ? true :
					_('Expecting: %s').format(_('valid URL'));
			} catch (e) {
				return _('Expecting: %s').format(_('valid URL'));
			}
		};

		o = s.taboption('derp', form.ListValue, 'derp_tls_mode', _('DERP certificate source'),
			_('Use certificate files or ACME for a public DERP server. The Tailscale certificate option is intended for Tailnet-only deployments and requires HTTPS certificates enabled in Tailnet DNS settings.'));
		o.value('manual', _('Certificate files'));
		if (features.with_acme)
			o.value('acme', _('ACME'));
		o.value('tailscale', _('Tailscale certificate'));
		o.default = 'manual';
		o.depends({ enabled: '1', derp_server_enabled: '1' });
		o.rmempty = false;

		o = s.taboption('derp', form.Value, 'derp_cert_path', _('DERP certificate path'));
		o.default = '/etc/sbproxy/certs/server_publickey.pem';
		o.depends({ enabled: '1', derp_server_enabled: '1', derp_tls_mode: 'manual' });
		o.validate = sb.validateCertificatePath;
		o.rmempty = false;

		o = s.taboption('derp', form.Value, 'derp_key_path', _('DERP private key path'));
		o.default = '/etc/sbproxy/certs/server_privatekey.pem';
		o.depends({ enabled: '1', derp_server_enabled: '1', derp_tls_mode: 'manual' });
		o.validate = sb.validateCertificatePath;
		o.rmempty = false;

	if (features.with_acme) {
		o = s.taboption('derp', form.DynamicList, 'derp_acme_domain', _('DERP domains'));
		o.datatype = 'hostname';
		o.depends({ enabled: '1', derp_server_enabled: '1', derp_tls_mode: 'acme' });
		o.rmempty = false;

		o = s.taboption('derp', form.Value, 'derp_acme_email', _('DERP ACME email'));
		o.depends({ enabled: '1', derp_server_enabled: '1', derp_tls_mode: 'acme' });
		o.rmempty = false;
		o.validate = function(sectionId, value) {
			return !sectionId || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value || '') ? true :
				_('Expecting: %s').format(_('valid email address'));
		};

		o = s.taboption('derp', form.ListValue, 'derp_acme_provider', _('DERP ACME provider'));
		o.value('letsencrypt', _('Let\'s Encrypt'));
		o.value('zerossl', _('ZeroSSL'));
		o.default = 'letsencrypt';
		o.depends({ enabled: '1', derp_server_enabled: '1', derp_tls_mode: 'acme' });
		o.rmempty = false;

		o = s.taboption('derp', form.Value, 'derp_acme_http_port', _('DERP ACME alternative HTTP port'));
		o.datatype = 'port';
		o.depends({ enabled: '1', derp_server_enabled: '1', derp_tls_mode: 'acme' });

		o = s.taboption('derp', form.Value, 'derp_acme_tls_port', _('DERP ACME alternative TLS port'));
		o.datatype = 'port';
		o.depends({ enabled: '1', derp_server_enabled: '1', derp_tls_mode: 'acme' });
	}

		o = s.taboption('derp', form.ListValue, 'derp_home', _('DERP home page'));
		o.value('', _('Default information page'));
		o.value('blank', _('Blank page'));
		o.default = '';
		o.editable = true;
		o.depends({ enabled: '1', derp_server_enabled: '1' });
		o.validate = function(sectionId, value) {
			if (!value || value === 'blank')
				return true;
			try {
				const url = new URL(value);
				return [ 'http:', 'https:' ].includes(url.protocol) && !!url.hostname ? true :
					_('Expecting: %s').format(_('blank or valid URL'));
			} catch (e) {
				return _('Expecting: %s').format(_('blank or valid URL'));
			}
		};

		o = s.taboption('derp', form.DynamicList, 'derp_mesh_server', _('DERP mesh peers'),
			_('Other DERP servers in host:port format. All mesh peers share the configured PSK.'));
		o.placeholder = 'derp2.example.com:443';
		o.depends({ enabled: '1', derp_server_enabled: '1' });
		o.rmempty = true;
		o.validate = function(sectionId, value) {
			const match = String(value || '').match(/^(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9._-]+):(\d{1,5})$/);
			if (value && (!match || Number(match[1]) < 1 || Number(match[1]) > 65535))
				return _('Expecting: %s').format(_('host:port'));
			if (value && !this.section.formvalue(sectionId, 'derp_mesh_psk') &&
			    !this.section.formvalue(sectionId, 'derp_mesh_psk_file'))
				return _('A mesh PSK or PSK file is required when DERP mesh peers are configured.');
			return true;
		};

		o = s.taboption('derp', form.Value, 'derp_mesh_psk', _('DERP mesh PSK'));
		o.password = true;
		o.depends({ enabled: '1', derp_server_enabled: '1', derp_mesh_psk_file: '' });
		o.rmempty = true;
		o.validate = function(sectionId, value) {
			return !value || /^[0-9a-f]{64}$/.test(value) ? true :
				_('Expecting: %s').format(_('64 lowercase hexadecimal characters'));
		};

		o = s.taboption('derp', form.Value, 'derp_mesh_psk_file', _('DERP mesh PSK file'));
		o.depends({ enabled: '1', derp_server_enabled: '1', derp_mesh_psk: '' });
		o.rmempty = true;
		o.validate = function(sectionId, value) {
			return !value || value.startsWith('/') ? true : _('Expecting: %s').format(_('absolute path'));
		};

		o = s.taboption('derp', form.Flag, 'derp_stun_enabled', _('Enable DERP STUN'));
		o.default = o.enabled;
		o.depends({ enabled: '1', derp_server_enabled: '1' });
		o.rmempty = false;

		o = s.taboption('derp', form.Value, 'derp_stun_listen', _('DERP STUN listen address'));
		o.default = '::';
		o.datatype = 'ipaddr';
		o.depends({ enabled: '1', derp_server_enabled: '1', derp_stun_enabled: '1' });
		o.rmempty = false;

		o = s.taboption('derp', form.Value, 'derp_stun_port', _('DERP STUN port'));
		o.default = '3478';
		o.datatype = 'port';
		o.depends({ enabled: '1', derp_server_enabled: '1', derp_stun_enabled: '1' });
		o.rmempty = false;

		o = s.taboption('authentication', form.Value, 'control_url', _('Control server'),
			_('Leave blank for the official Tailscale control plane, or enter a Headscale URL.'));
		o.placeholder = 'https://controlplane.tailscale.com';
		o.depends('enabled', '1');
		o.rmempty = true;
		o.validate = function(sectionId, value) {
			if (!value)
				return true;
			try {
				const url = new URL(value);
				return [ 'http:', 'https:' ].includes(url.protocol) && !!url.hostname ? true :
					_('Expecting: %s').format(_('valid URL'));
			} catch (e) {
				return _('Expecting: %s').format(_('valid URL'));
			}
		};

		o = s.taboption('authentication', form.Value, 'auth_key', _('Auth key'));
		o.password = true;
		o.depends('enabled', '1');
		o.rmempty = true;

		o = s.taboption('authentication', form.Value, 'auth_key_file', _('Auth key file'));
		o.placeholder = '/etc/sbproxy/tailscale/auth.key';
		o.depends('enabled', '1');
		o.rmempty = true;
		o.validate = function(sectionId, value) {
			return !value || value.startsWith('/') ? true : _('Expecting: %s').format(_('absolute path'));
		};

		o = s.taboption('authentication', form.Flag, 'ephemeral', _('Ephemeral node'));
		o.default = o.disabled;
		o.depends('enabled', '1');
		o.rmempty = false;

		o = s.taboption('authentication', form.DynamicList, 'advertise_tags', _('ACL tags'));
		o.placeholder = 'tag:router';
		o.depends('enabled', '1');
		o.rmempty = true;

		o = s.taboption('advanced', form.Value, '_ping_target', _('Peer test target'),
			_('Enter a Tailscale IP address, machine name, or MagicDNS name.'));
		o.depends('enabled', '1');
		o.rmempty = true;
		o.validate = function(sectionId, value) {
			return !value || /^[A-Za-z0-9_.:-]+$/.test(value) ? true :
				_('Expecting: %s').format(_('valid host name or IP address'));
		};

		o = s.taboption('advanced', form.Button, '_ping', _('Peer connectivity'));
		o.inputtitle = _('Ping peer');
		o.inputstyle = 'action';
		o.depends('enabled', '1');
		o.onclick = async function(sectionId) {
			if (m.readonly || !L.hasViewPermission()) return;
			const target = this.section.formvalue(sectionId, '_ping_target');
			if (!target) {
				ui.addNotification(null, E('p', {}, _('Enter a peer test target first.')), 'warning');
				return;
			}
			const result = await L.resolveDefault(callTailscalePing(target), { code: 1 });
			ui.addNotification(null, E('pre', { 'style': 'white-space:pre-wrap;overflow-wrap:anywhere' },
				(result.output || (result.code === 0 ? _('Peer is reachable.') : _('Peer test failed.'))).trim()),
				result.code === 0 ? 'info' : 'error');
		};

		o = s.taboption('advanced', form.Value, 'state_directory', _('State directory'));
		o.default = '/etc/sbproxy/tailscale';
		o.depends('enabled', '1');
		o.rmempty = false;
		o.validate = function(sectionId, value) {
			return value?.startsWith('/') ? true : _('Expecting: %s').format(_('absolute path'));
		};

		o = s.taboption('advanced', form.Value, 'system_interface_name', _('System interface'),
			_('Keep tailscale0 unless another Tailscale-compatible device name is explicitly required.'));
		o.default = 'tailscale0';
		o.depends('enabled', '1');
		o.rmempty = false;
		o.validate = function(sectionId, value) {
			return /^[A-Za-z0-9_.-]+$/.test(value || '') ? true : _('Expecting: %s').format(_('valid interface name'));
		};

		o = s.taboption('advanced', form.Value, 'system_interface_mtu', _('Interface MTU'));
		o.default = '1280';
		o.datatype = 'range(1280,9000)';
		o.depends('enabled', '1');
		o.rmempty = false;

		o = s.taboption('advanced', form.Value, 'listen_port', _('UDP port'));
		o.default = '41641';
		o.datatype = 'port';
		o.depends('enabled', '1');
		o.rmempty = false;

		o = s.taboption('advanced', widgets.DeviceSelect, 'bind_interface', _('Underlay interface'));
		o.multiple = false;
		o.noaliases = true;
		o.depends('enabled', '1');

		o = s.taboption('advanced', form.Value, 'udp_timeout', _('UDP NAT expiration time'));
		o.default = '300';
		o.datatype = 'uinteger';
		o.depends('enabled', '1');
		o.rmempty = false;

		/* LuCI removes options hidden by unsatisfied dependencies on save unless
		 * retain is enabled.  Toggling embedded Tailscale off must stop the
		 * backend without erasing its device, route, DNS, security or relay
		 * settings, so retain every real UCI option in this section. */
		for (const option of s.children) {
			if (option.option && !option.option.startsWith('_'))
				option.retain = true;
		}

		let statusRefreshPromise, dashboard;
		function refreshTailscaleStatus() {
			if (statusRefreshPromise)
				return statusRefreshPromise;

			/* The backend status call executes several sing-box API commands. Keep
			 * it bounded so a hung API cannot block every later poll/focus refresh. */
			statusRefreshPromise = L.resolveDefault(resolveTailscaleStatus(4000, null), null).then((status) => {
				const available = typeof status?.enabled === 'boolean';
				if (available) {
					standaloneInstalled = status.standalone_installed === true;
					addPeerRouteChoices(status);
					addExitNodeChoices(status);
				}
				dashboard?.update(available ? status : null, !available);
				return status;
			}).finally(() => {
				statusRefreshPromise = null;
			});

			return statusRefreshPromise;
		}

		const refreshOnFocus = () => {
			if (document.hidden || !dashboard?.node.isConnected)
				return;
			refreshTailscaleStatus();
			refreshAdvertiseRouteChoices();
		};
		document.addEventListener('visibilitychange', refreshOnFocus);
		window.addEventListener('focus', refreshOnFocus);
		window.addEventListener('pageshow', refreshOnFocus);
		window.addEventListener('online', refreshOnFocus);
		/* The focus/visibility hooks below provide immediate refreshes; keep the
		 * background poll at the normal five-second cadence to avoid spawning the
		 * several embedded Tailscale API commands every second on small routers. */
		poll.add(refreshTailscaleStatus, 5);

		/* The controls keep their LuCI option grouping. Native disclosures replace the tab strip. */
		s.tabs = null;
		return m.render().then((node) => {
			/* The first status read is intentionally bounded so a slow router does
			 * not block LuCI. Populate choices once the form widget is available;
			 * subsequent poll cycles keep it current as Tailscale comes online. */
			addPeerRouteChoices(tailscaleStatus);
			addAdvertiseRouteChoices(localAdvertiseSubnets);
			addExitNodeChoices(tailscaleStatus);
			/* The view inserts the resolved map into #view after this callback;
			 * defer the first live refresh one turn so getUIElement() can find the
			 * rendered widgets as well as the account/status containers. */
			window.setTimeout(() => {
				refreshTailscaleStatus();
				refreshAdvertiseRouteChoices();
			}, 0);
			dashboard = tailscaleDashboard({
				peer: configuredPeerRoutes, advertise: configuredAdvertiseRoutes, accept: acceptRoutes
			}, !m.readonly && !!L.hasViewPermission(), async () => {
				await statusRefreshPromise;
				return refreshTailscaleStatus();
			});
			if (typeof tailscaleStatus.enabled === 'boolean')
				dashboard.update(tailscaleStatus);
			return E('div', { 'class': 'sbp-page sbp-page--tailscale' }, [
				E('h2', {}, _('Virtual Networking')),
				dashboard.node,
				E('section', { 'class': 'sbp-section', 'aria-labelledby': 'tailscale-settings' }, [
					E('h3', { 'id': 'tailscale-settings', 'tabindex': '-1' }, _('Settings')), node
				])
			]);
		});
	}
});

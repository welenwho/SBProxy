import assert from 'node:assert/strict';
import fs from 'node:fs';

String.prototype.format = function (...args) {
	let i = 0;
	return this.replace(/%[sd]/g, () => args[i++]);
};

let focused = null;
let modal = null;
function makeNode(tag, attrs = {}, children = []) {
	if (typeof attrs !== 'object' || attrs === null || Array.isArray(attrs))
		[attrs, children] = [{}, attrs];
	if (Array.isArray(children))
		assert.ok(children.every((child) => child != null), `Rendered <${tag}> children cannot include null or undefined`);
	const attrMap = { ...attrs };
	const list = Array.isArray(children) ? children.slice() : (children != null ? [children] : []);
	return {
		tag,
		attrs: attrMap,
		children: list,
		dataset: {},
		isConnected: true,
		hidden: false,
		disabled: false,
		get textContent() { return this.children.map((c) => typeof c === 'object' ? c.textContent : String(c)).join(''); },
		contains(el) { return this === el || this.children.some((c) => typeof c === 'object' && c?.contains?.(el)); },
		setAttribute(name, value) { attrMap[name] = value; },
		getAttribute(name) { return name in attrMap ? attrMap[name] : null; },
		hasAttribute(name) { return name in attrMap && attrMap[name] != null; },
		removeAttribute(name) { delete attrMap[name]; },
		focus() { focused = this; },
		addEventListener() {},
		prepend(child) { this.children.unshift(child); },
		replaceChildren(...next) { this.children.splice(0, this.children.length, ...next); }
	};
}

// 1. Tailscale view: LuCI 23.05 modal cancel/action safety & zero null children.
{
	const tsSource = fs.readFileSync(new URL('../htdocs/luci-static/resources/view/sbproxy/tailscale.js', import.meta.url), 'utf8');
	const rpcCalls = [];
	const rpc = {
		declare: ({ method }) => async (...args) => {
			rpcCalls.push([method, ...args]);
			if (method === 'tailscale_peer_details')
				return { code: 0, peer: { address: '100.100.11.20', host_name: 'peer-1', ips: ['100.100.11.20'], online: true } };
			return { code: 0 };
		}
	};
	const ui = {
		showModal(_title, children) {
			assert.ok(Array.isArray(children) && children.every((c) => c != null), 'Tailscale modal children cannot include null or undefined');
			modal = children;
		},
		hideModal() { modal = null; }
	};
	const dom = {
		content(node, children) {
			if (Array.isArray(children))
				assert.ok(children.every((c) => c != null), 'dom.content children cannot include null or undefined');
			node.children = Array.isArray(children) ? children : [children];
		}
	};
	const L = {
		resolveDefault: (p, fallback) => Promise.resolve(p).catch(() => fallback),
		toArray: (v) => Array.isArray(v) ? v : (v ? [v] : []),
		hasViewPermission: () => true
	};
	const document = { activeElement: null, querySelector: () => null, querySelectorAll: () => [] };
	const { showTailscalePeerDetails, renderTailscalePeers, tailscaleDashboard } = Function(
		'rpc', 'ui', 'dom', 'E', '_', 'L', 'network', 'window', 'document',
		tsSource.slice(0, tsSource.indexOf('return view.extend({')) +
		'\nreturn { showTailscalePeerDetails, renderTailscalePeers, tailscaleDashboard };'
	)(rpc, ui, dom, makeNode, (s) => s, L, {}, { setTimeout, clearTimeout }, document);

	// Peer without address omits actions without null children.
	const peerList = renderTailscalePeers({
		running: true, peers_available: true,
		peers: [{ host_name: 'no-addr', online: false }, { address: '100.100.11.20', host_name: 'peer-1', online: true }]
	}, true);
	assert.equal(peerList.children.length, 2);
	assert.equal(peerList.children[1].children.length, 1);

	// Peer Details modal: Close is FIRST in .right (safe for 23.05 Escape) in both writable and read-only modes.
	const opener = makeNode('button');
	for (const canWrite of [true, false]) {
		rpcCalls.length = 0;
		showTailscalePeerDetails({ address: '100.100.11.20', host_name: 'peer-1' }, opener, canWrite);
		const actionBar = modal.find((node) => typeof node.attrs.class === 'string' && node.attrs.class.split(' ').includes('right'));
		assert.ok(actionBar, 'Peer Details modal must contain a .right action bar');
		assert.equal(actionBar.children[0].attrs['data-modal-cancel'], '');
		assert.equal(actionBar.children[0].textContent, 'Close');
		assert.equal(actionBar.children.length, canWrite ? 3 : 2);
		assert.equal(focused, actionBar.children[0]);
		const callsAfterOpen = rpcCalls.length;
		actionBar.children[0].attrs.click();
		assert.equal(modal, null);
		assert.equal(focused, opener);
		assert.equal(rpcCalls.length, callsAfterOpen, 'Closing Peer Details must not trigger retry or ping RPCs');
	}

	// Logout confirm modal: Cancel is FIRST in .right and cancels with zero logout RPCs.
	const dash = tailscaleDashboard({ peer: [], advertise: [], accept: true }, true, () => {});
	dash.update({
		code: 0, enabled: true, running: true, backend_state: 'Running',
		self: { user: 'u@example.invalid', ips: ['100.100.11.10'] },
		peers_available: true, peers: [], interface: { present: true, up: true, ipv4: ['100.100.11.10'] }
	});
	const findNode = (node, pred) => {
		if (!node || typeof node !== 'object') return null;
		if (pred(node)) return node;
		for (const c of (node.children || [])) {
			const hit = findNode(c, pred);
			if (hit) return hit;
		}
		return null;
	};
	const logoutBtn = findNode(dash.node, (n) => n.tag === 'button' && n.textContent === 'Log out');
	assert.ok(logoutBtn);
	rpcCalls.length = 0;
	logoutBtn.attrs.click();
	const logoutActions = modal.find((node) => typeof node.attrs.class === 'string' && node.attrs.class.split(' ').includes('right'));
	assert.ok(logoutActions);
	assert.equal(logoutActions.children[0].attrs['data-modal-cancel'], '');
	assert.equal(logoutActions.children[0].textContent, 'Cancel');
	assert.equal(focused, logoutActions.children[0]);
	logoutActions.children[0].attrs.click();
	assert.equal(modal, null);
	assert.equal(focused, logoutBtn);
	assert.equal(rpcCalls.length, 0);

	// Settings disclosures without descriptions filter null children before passing to E().
	assert.match(tsSource, /description \? E\('p', \{ 'class': 'cbi-section-descr' \}, description\) : null, content\s*\]\.filter\(Boolean\)/);
}

// 2. Server view: LuCI 23.05 data-title table normalization & modern LuCI preservation.
{
	const srvSource = fs.readFileSync(new URL('../htdocs/luci-static/resources/view/sbproxy/server.js', import.meta.url), 'utf8');
	const uciData = {
		srv_short: { label: 'Short' },
		srv_long: { label: 'VeryLongServerNameExceedingTwentyChars12345' }
	};
	const makeOpt = () => ({ value() {}, depends() {} });
	const grid = {
		tab() {},
		option: makeOpt,
		taboption: makeOpt,
		renderContents() { return currentSection; }
	};
	let currentSection;
	const formStub = {
		Value: { extend: () => function () {} },
		Map: function () {
			this.section = (type) => type === 'GridSection' ? grid : { option: makeOpt };
		},
		NamedSection: 'NamedSection',
		GridSection: 'GridSection',
		Flag: 'Flag', ListValue: 'ListValue', DummyValue: 'DummyValue',
		DynamicList: 'DynamicList', Button: 'Button', TextValue: 'TextValue'
	};
	const viewObj = Function('form', 'rpc', 'uci', 'ui', 'view', 'sb', 'settings', 'sbpUI', 'widgets', 'E', 'L', '_', srvSource)(
		formStub, { declare: () => () => {} },
		{ load: async () => 'sbproxy', get: (_c, id, k) => uciData[id]?.[k] },
		{ createHandlerFn: () => () => {} },
		{ extend: (o) => o },
		{ shadowsocks_encrypt_methods: [], tls_versions: [], tls_cipher_suites: [], CBIStaticList: 'CBIStaticList' },
		{ addStatus() {}, grid() {}, render: () => 'rendered' },
		{ loadStyles() {} },
		{ DeviceSelect: 'DeviceSelect' },
		makeNode,
		{ bind: (fn) => fn },
		(s) => s
	);
	viewObj.render(['sbproxy', { with_quic: true, with_acme: true }]);

	// Case A: LuCI 23.05 table (data-title on header & rows, no .cbi-section-table-titles td).
	const header23 = makeNode('tr', { class: 'tr cbi-section-table-titles named', 'data-title': 'Name' }, [
		makeNode('th', { class: 'th' }, ['Enable'])
	]);
	const rowShort23 = makeNode('tr', { class: 'tr', 'data-sid': 'srv_short', 'data-title': 'Short' }, [makeNode('td')]);
	rowShort23.dataset.sid = 'srv_short';
	rowShort23.querySelector = () => null;
	const rowLong23 = makeNode('tr', { class: 'tr', 'data-sid': 'srv_long', 'data-title': uciData.srv_long.label }, [makeNode('td')]);
	rowLong23.dataset.sid = 'srv_long';
	rowLong23.querySelector = () => null;
	currentSection = {
		querySelector: (sel) => sel === 'tr.cbi-section-table-titles' ? header23 : null,
		querySelectorAll: (sel) => sel === 'tr[data-sid]' ? [rowShort23, rowLong23] : []
	};
	grid.renderContents();
	assert.equal(header23.hasAttribute('data-title'), false);
	assert.equal(header23.children[0].tag, 'th');
	assert.equal(header23.children[0].textContent, 'Name');
	assert.equal(header23.children[0].hasAttribute('data-sortable-row'), false);
	assert.equal(rowShort23.hasAttribute('data-title'), false);
	assert.equal(rowShort23.children[0].tag, 'td');
	assert.equal(rowShort23.children[0].children[0].tag, 'span');
	assert.equal(rowLong23.hasAttribute('data-title'), false);
	assert.equal(rowLong23.children[0].children[0].tag, 'details');
	assert.equal(rowLong23.children[0].children[0].attrs.class, 'sbp-server-name');

	// Case B: Modern LuCI table (no data-title on header, existing .cbi-section-table-titles td).
	const headerMod = makeNode('tr', { class: 'tr cbi-section-table-titles named' }, [
		makeNode('th', { class: 'th' }, ['Name'])
	]);
	const cellMod = makeNode('td', { class: 'td cbi-value-field cbi-section-table-titles' }, [uciData.srv_long.label]);
	const rowMod = makeNode('tr', { class: 'tr', 'data-sid': 'srv_long', 'data-title': uciData.srv_long.label }, [cellMod]);
	rowMod.dataset.sid = 'srv_long';
	rowMod.querySelector = (sel) => sel === ':scope > .cbi-section-table-titles' ? cellMod : null;
	currentSection = {
		querySelector: (sel) => sel === 'tr.cbi-section-table-titles' ? headerMod : null,
		querySelectorAll: (sel) => sel === 'tr[data-sid]' ? [rowMod] : []
	};
	grid.renderContents();
	assert.equal(headerMod.children.length, 1);
	assert.equal(rowMod.children.length, 1);
	assert.equal(cellMod.children[0].tag, 'details');
	assert.equal(cellMod.children[0].attrs.class, 'sbp-server-name');
}

console.log('Tailscale and Server LuCI 23.05 dialog, optional child and table title compatibility passed');

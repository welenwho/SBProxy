import fs from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const clientPath = fileURLToPath(new URL('../htdocs/luci-static/resources/view/sbproxy/client.js', import.meta.url));
const source = fs.readFileSync(clientPath, 'utf8');

// 1. Every RichListValue selector in client.js must use capability fallback to form.ListValue.
const allRichRefs = source.match(/\bform\.RichListValue\b/g) || [];
const safeRichRefs = source.match(/\bform\.RichListValue\s*\?\?\s*form\.ListValue\b/g) || [];
assert.equal(allRichRefs.length, 8, 'Expected 8 RichListValue selectors in client.js');
assert.equal(safeRichRefs.length, allRichRefs.length, 'Every form.RichListValue must fall back to form.ListValue');

// Verify all 8 target selector options use the fallback and preserve real values & readable labels.
const expectedOptions = [
	['main_node', "o = s.taboption('routing', form.RichListValue ?? form.ListValue, 'main_node'"],
	['default_outbound', "so = ss.option(form.RichListValue ?? form.ListValue, 'default_outbound'"],
	['default_outbound_dns', "so = ss.option(form.RichListValue ?? form.ListValue, 'default_outbound_dns'"],
	['domain_route.node', "go = groups.taboption('general', form.RichListValue ?? form.ListValue, 'node'"],
	['routing_node.node', "so = ss.option(form.RichListValue ?? form.ListValue, 'node'"],
	['routing_node.outbound', "so = ss.option(form.RichListValue ?? form.ListValue, 'outbound'"],
	['routing_rule.outbound', "so = ss.taboption('field_other', form.RichListValue ?? form.ListValue, 'outbound'"],
	['dns_rule.server', "so = ss.taboption('field_other', form.RichListValue ?? form.ListValue, 'server'"]
];
for (const [label, snippet] of expectedOptions)
	assert.ok(source.includes(snippet), `Missing RichListValue fallback for ${label}`);

// Verify capability selection works both with and without form.RichListValue on sliced blocks.
const listMarker = Symbol('ListValue');
const richMarker = Symbol('RichListValue');
const makeChoiceRecord = (type, name) => ({
	type,
	name,
	choices: [],
	depends() {},
	value(k, v) { this.choices.push([k, v]); }
});

for (const hasRich of [false, true]) {
	const form = hasRich
		? { SectionValue: 'SV', GridSection: 'GS', NamedSection: 'NS', Value: 'V', Flag: 'F', DummyValue: 'D', DynamicList: 'DL', TextValue: 'TV', MultiValue: 'MV', ListValue: listMarker, RichListValue: richMarker }
		: { SectionValue: 'SV', GridSection: 'GS', NamedSection: 'NS', Value: 'V', Flag: 'F', DummyValue: 'D', DynamicList: 'DL', TextValue: 'TV', MultiValue: 'MV', ListValue: listMarker };
	const expectedType = hasRich ? richMarker : listMarker;

	// Routing nodes slice (tests routing_node.node and routing_node.outbound + readable textvalue)
	const rnStart = source.indexOf('/* Routing nodes start */');
	const rnEnd = source.indexOf('/* Routing nodes end */', rnStart);
	assert.ok(rnStart > 0 && rnEnd > rnStart, 'Routing nodes block missing');
	const rnOptions = {};
	const rnSub = {
		option(type, name) { return (rnOptions[name] = makeChoiceRecord(type, name)); }
	};
	const sMock = {
		tab() {},
		taboption() { return { depends() {}, subsection: rnSub }; }
	};
	const uciMock = {
		sections(_cfg, type, cb) {
			if (type === 'routing_node') cb({ '.name': 'rn1', enabled: '1', label: 'Stream Outbound', node: 'node_a' });
		},
		get(_cfg, sid, opt) {
			if (sid === 'rn1' && opt === 'node') return 'node_a';
			return null;
		}
	};
	const settingsMock = {
		keepChoice(opt, val, tpl) {
			if (val && !opt.choices.some(([k]) => k === val)) opt.value(val, tpl.replace('%s', val));
		},
		choiceLabel(opt, sid) {
			const val = opt.cfgvalue(sid);
			const hit = opt.choices.find(([k]) => k === val);
			return hit ? hit[1] : val ?? '—';
		}
	};
	Function('s', 'form', 'sb', 'uci', 'data', 'proxy_nodes', 'subscription_sources', 'L', 'E', 'settings', '_',
		'let o, ss, so;\n' + source.slice(rnStart, rnEnd))(
		sMock, form, { loadModalTitle() {}, loadDefaultLabel() {}, renderSectionAdd() {}, validateUniqueValue() {}, CBIStaticList: 'SL', CBIEmptySafeMultiValue: 'EMV' },
		uciMock, ['sbproxy'], { node_a: '[vless] HK 01' }, [], { bind: () => () => {} },
		(_tag, _attrs, children) => children.join(''), settingsMock, (x) => x
	);
	assert.equal(rnOptions.node.type, expectedType, `routing_node.node type mismatch (hasRich=${hasRich})`);
	assert.equal(rnOptions.outbound.type, expectedType, `routing_node.outbound type mismatch (hasRich=${hasRich})`);
	assert.deepEqual(rnOptions.node.choices, [['urltest', 'URLTest'], ['node_a', '[vless] HK 01']]);
	rnOptions.node.cfgvalue = () => 'node_a';
	assert.equal(rnOptions.node.textvalue('rn1'), '[vless] HK 01', 'routing_node.node table cell must show readable label');
}

// 2. Verify client load() tolerates ONLY missing wireless (uci/get ubus code 4) and never swallows other errors.
const loadBody = source.slice(
	source.indexOf('\tload() {') + '\tload() {'.length,
	source.indexOf('\n\trender(data) {')
).replace(/},\s*$/, '');
const runLoad = Function('uci', 'sb', 'network', 'L', 'callIngressStatus', loadBody);

const invokeLoad = (uciLoadImpl) => {
	const unloaded = [];
	const uci = {
		load: uciLoadImpl,
		unload(name) { unloaded.push(name); },
		get: () => '0'
	};
	return {
		unloaded,
		promise: runLoad(
			uci,
			{ getBuiltinFeatures: async () => ({ version: '1.14.12' }) },
			{ getHostHints: async () => ({ hosts: {} }) },
			{ resolveDefault: (p) => p },
			async () => ({})
		)
	};
};

// Missing wireless (ubus code 4, English and localized) -> resolves cleanly and unloads wireless
for (const msg of [
	'RPC call to uci/get failed with ubus code 4: Resource not found\n  at handleCallReply',
	'RPC call to uci/get failed with ubus code 4: 未找到资源\n  at handleCallReply'
]) {
	const { unloaded, promise } = invokeLoad(async (name) => {
		if (name === 'wireless') {
			const err = new Error(msg);
			err.name = 'RPCError';
			throw err;
		}
		return [name];
	});
	const data = await promise;
	assert.equal(data.length, 5);
	assert.deepEqual(data[0], ['sbproxy']);
	assert.deepEqual(data[3], []);
	assert.deepEqual(unloaded, ['wireless']);
}

// Permission denied (ubus code 6), other ubus codes, HTTP errors, and other RPC methods on wireless MUST reject
for (const [name, msg] of [
	['RPCError', 'RPC call to uci/get failed with ubus code 6: Permission denied'],
	['RPCError', 'RPC call to uci/get failed with ubus code 5: No data received'],
	['RPCError', 'RPC call to uci/get failed with ubus code 40: Unknown error code'],
	['RPCError', 'RPC call to uci/get failed with HTTP error 403: Forbidden'],
	['RPCError', 'RPC call to file/read failed with ubus code 4: Resource not found'],
	['NetworkError', 'RPC call to uci/get failed with ubus code 4: Resource not found']
]) {
	const { unloaded, promise } = invokeLoad(async (pkg) => {
		if (pkg === 'wireless') {
			const err = new Error(msg);
			err.name = name;
			throw err;
		}
		return [pkg];
	});
	await assert.rejects(() => promise, { name, message: msg });
	assert.deepEqual(unloaded, [], `Must not unload on non-not-found error: ${name}: ${msg}`);
}

// Missing sbproxy (ubus code 4) MUST still reject
{
	const { unloaded, promise } = invokeLoad(async (pkg) => {
		if (pkg === 'sbproxy') {
			const err = new Error('RPC call to uci/get failed with ubus code 4: Resource not found');
			err.name = 'RPCError';
			throw err;
		}
		return [pkg];
	});
	await assert.rejects(() => promise, { name: 'RPCError' });
	assert.deepEqual(unloaded, []);
}

console.log('Client LuCI 23.05/modern compatibility and optional wireless config tests passed');

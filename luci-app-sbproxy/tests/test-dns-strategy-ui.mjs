import fs from 'node:fs';
import assert from 'node:assert/strict';

const client = fs.readFileSync(
	new URL('../htdocs/luci-static/resources/view/sbproxy/client.js', import.meta.url),
	'utf8'
);
const pot = fs.readFileSync(
	new URL('../po/templates/sbproxy.pot', import.meta.url),
	'utf8'
);
const zh = fs.readFileSync(
	new URL('../po/zh_Hans/sbproxy.po', import.meta.url),
	'utf8'
);

const dnsRuleStart = client.indexOf('/* DNS rules start */');
const dnsRuleEnd = client.indexOf('/* DNS rules end */', dnsRuleStart);
assert(dnsRuleStart > 0 && dnsRuleEnd > dnsRuleStart, 'DNS rules section not found');
const dnsRuleBlock = client.slice(dnsRuleStart, dnsRuleEnd);

const fields = [];
const ss = {
	tab() {},
	option(type, name, label, descr) {
		return this.taboption(null, type, name, label, descr);
	},
	taboption(tab, type, name, label, descr) {
		const o = {
			tab,
			name,
			label,
			descr,
			dependencies: [],
			values: [],
			depends(a, b) {
				this.dependencies.push(typeof a === 'string' ? { [a]: b } : a);
			},
			value(value, text) {
				this.values.push([value, text]);
			}
		};
		fields.push(o);
		return o;
	}
};
const s = {
	tab() {},
	taboption() {
		return {
			depends() {},
			subsection: ss
		};
	}
};
const noop = () => {};
const sb = {
	loadModalTitle: noop,
	loadDefaultLabel: noop,
	renderSectionAdd: noop,
	validateUniqueValue: noop,
	validatePortRange: noop,
	CBIStaticList: {}
};

const oldFormat = String.prototype.format;
String.prototype.format = function (...args) {
	let i = 0;
	return this.replace(/%[sh]/g, () => String(args[i++]));
};
try {
	Function(
		'dnsSettings', 'form', 'sb', '_', 'L', 'uci', 'data', 'E', 'settings',
		'let o, ss, so;\n' + dnsRuleBlock
	)(
		s,
		{
			SectionValue: {}, GridSection: {}, Value: {}, Flag: {},
			ListValue: {}, DynamicList: {}, MultiValue: {}
		},
		sb,
		(text) => text,
		{ bind: () => noop, toArray: value => value ? [].concat(value) : [] },
		{ sections: noop },
		['sbproxy'],
		(_tag, _attributes, contents) => contents.join(''),
		{ choiceLabel: (option, id) => option.vallist[option.keylist.indexOf(option.cfgvalue(id))] }
	);
} finally {
	if (oldFormat) String.prototype.format = oldFormat;
	else delete String.prototype.format;
}

const strategy = fields.find((f) => f.name === 'domain_strategy');
assert(strategy, 'dns_rule domain_strategy field missing');
assert.equal(strategy.tab, 'field_other');
assert.equal(strategy.label, 'Domain strategy');
assert.equal(strategy.modalonly, true);
assert.deepEqual(
	strategy.values.map((v) => v[0]),
	['', 'ipv4_only', 'ipv6_only'],
	'dns_rule domain_strategy must expose only 1.14-compatible Default / IPv4 only / IPv6 only'
);

function visible(field, state) {
	return !field.dependencies.length ||
		field.dependencies.some((d) => Object.entries(d).every(([k, v]) => state[k] === v));
}

for (const action of ['route', 'evaluate', 'route-options'])
	assert.equal(visible(strategy, { action }), true, `domain_strategy must be visible for ${action}`);
for (const action of ['respond', 'reject', 'predefined'])
	assert.equal(visible(strategy, { action }), false, `domain_strategy must be hidden for ${action}`);

const network = fields.find(f => f.name === 'network');
const protocol = fields.find(f => f.name === 'protocol');
const summary = fields.find(f => f.name === '_network_protocol');
assert.equal(network.modalonly, true);
assert.equal(protocol.modalonly, true);
assert.equal(summary.modalonly, false);
assert.equal(fields.find(f => f.name === 'server').label, 'DNS server');
const preview = (transport, sniffed) => summary.textvalue.call({
	section: {
		getOption(name) {
			const option = name === 'network' ? network : protocol;
			return {
				cfgvalue: () => name === 'network' ? transport : sniffed,
				keylist: option.values.map(v => v[0]),
				vallist: option.values.map(v => v[1])
			};
		}
	}
}, 'test_rule');
assert.equal(preview('', []), '');
assert.equal(preview('', ['tls']), 'TLS');
assert.equal(preview('tcp', ['http', 'tls']), 'TCP · HTTP, TLS');

for (const msgid of [
	'Domain strategy',
	'IPv4-only DNS for proxied domains',
	'Restrict matched DNS queries to IPv4 or IPv6 by returning an empty NOERROR',
	'Return empty NOERROR responses for AAAA and HTTPS (type 65) queries on'
]) {
	assert(pot.includes(msgid), `sbproxy.pot missing: ${msgid}`);
	assert(zh.includes(msgid), `sbproxy.po missing: ${msgid}`);
}
assert(zh.includes('msgstr "代理域名仅 IPv4 解析"'), 'zh_Hans translation for proxy_dns_ipv4_only missing');

console.log('DNS strategy UI and translation tests passed');

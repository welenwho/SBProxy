import fs from 'node:fs';
import assert from 'node:assert/strict';
const client = fs.readFileSync(new URL('../htdocs/luci-static/resources/view/sbproxy/client.js', import.meta.url), 'utf8');
const helper = client.slice(client.indexOf('function proxyModeDepends('), client.indexOf('function firewallHostHints('));
const fields = [];
function field(tab, name, label) {
  const o = { tab, name, label, dependencies: [], values: [],
    depends(a, b) { this.dependencies.push(typeof a === 'string' ? { [a]: b } : a); },
    value(value, label) { this.values.push([value, label]); }
  };
  return o;
}
const s = { taboption(tab, type, name, label) {
  const o = field(tab, name, label);
  if (name === '_routing')
    o.subsection = { option: (_type, key, title) => field(tab, key, title) };
  else
    fields.push(o);
  return o;
} };
const start = client.indexOf("o = s.taboption('routing', form.ListValue, 'routing_mode'");
const end = client.indexOf("o = s.taboption('diversion'", start);
const dashboardStart = client.indexOf("o = s.taboption('dashboard', form.Flag, 'dashboard_enabled'");
const dashboardEnd = client.indexOf("s.tab('advanced'", dashboardStart);
assert(start > 0 && end > start);
const oldFormat = String.prototype.format;
String.prototype.format = function(...args) { let i = 0; return this.replace(/%[sh]/g, () => String(args[i++])); };
try {
  Function('s', 'form', 'sb', '_', 'features', 'proxy_nodes', 'subscription_sources', 'common_routing_ports',
    'settings', 'uci', 'data', 'E', helper + '\nlet o, ss, so;\n' + client.slice(start, end) + client.slice(dashboardStart, dashboardEnd))(
    s, {}, { dns_strategy: {} }, s => s, { with_gvisor: true }, { node1: 'Test node' }, [], '80,443',
    { keepChoice() {} }, { get() {} }, ['sbproxy'], (_tag, _attributes, contents) => contents.join('')
  );
} finally {
  if (oldFormat) String.prototype.format = oldFormat;
  else delete String.prototype.format;
}
assert.equal((client.match(/form.ListValue, 'routing_mode'/g) || []).length, 1);
assert.equal(fields[0].name, 'routing_mode');
assert.equal(String(fields[0].label), 'Proxy mode');
assert.deepEqual(fields[0].values.map(v => v[0]), ['disabled', 'bypass_mainland_china', 'custom', 'global']);
assert.equal(fields[0].default, 'disabled');
assert.equal(fields[0].dependencies.length, 0);
const helpFields = fields.splice(1, 4);
assert.deepEqual(fields.slice(0, 2).map(f => f.name), ['routing_mode', 'main_node']);
assert(fields.findIndex(f => f.name === 'routing_port') > fields.findIndex(f => f.name === 'main_node'));
assert.equal(String(fields.find(f => f.name === 'routing_port').label), 'Proxy ports');
function visible(field, state) {
  return !field.dependencies.length || field.dependencies.some(d => Object.entries(d).every(([k, v]) => state[k] === v));
}
for (const mode of ['disabled', 'bypass_mainland_china', 'custom', 'global']) {
  const state = { routing_mode: mode, main_node: 'urltest', routing_port: 'common', ipv6_support: '1',
    dashboard_enabled: '1', dashboard_ui: 'singbox', dashboard_allow_tailscale: '1', dashboard_tls_tailscale: '1' };
  const shown = fields.filter(f => visible(f, state));
  const help = helpFields.filter(f => visible(f, state));
  assert.deepEqual(help.map(f => f.name), ['_routing_mode_help_' + mode]);
  assert.ok(help[0].renderWidget().length > 0);
  assert.equal(shown[0].name, 'routing_mode');
  if (mode === 'disabled') {
    assert.deepEqual(shown.map(f => f.name), ['routing_mode']);
    for (const field of fields.filter(f => !visible(f, state) && f.name !== '_open_dashboard'))
      assert.equal(field.retain, true, field.name);
  } else {
    assert.deepEqual(shown.filter(f => f.name.startsWith('routing_')).map(f => f.name),
      ['routing_mode', 'routing_port', 'routing_port_extra']);
    assert(shown.some(f => f.name === 'dashboard_enabled'));
    for (const ports of ['', '80,443']) {
      const portState = { ...state, routing_port: ports };
      assert(!visible(fields.find(f => f.name === 'routing_port_extra'), portState));
      assert.deepEqual(fields.filter(f => f.name.startsWith('routing_') && visible(f, portState)).map(f => f.name),
        ['routing_mode', 'routing_port']);
    }
    const dashboardOff = { ...state, dashboard_enabled: '0' };
    assert.deepEqual(fields.filter(f => f.tab === 'dashboard' && visible(f, dashboardOff)).map(f => f.name), ['dashboard_enabled']);
  }
  if (mode === 'custom') assert(!shown.some(f => f.name.startsWith('main_urltest_')));
  const proxyIpv4 = fields.find(f => f.name === 'proxy_dns_ipv4_only');
  assert(proxyIpv4, 'proxy_dns_ipv4_only field missing');
  assert.equal(proxyIpv4.retain, true);
  assert.equal(visible(proxyIpv4, state), mode === 'bypass_mainland_china' || mode === 'global');
  assert.equal(visible(proxyIpv4, { ...state, ipv6_support: '0' }), false);
}
assert.equal(new Set(helpFields.map(f => f.renderWidget())).size, 4);
const portHelpers = client.slice(client.indexOf('function normalizeExtraPorts('), client.indexOf('const callIngressStatus'));
const extraWrites = [];
const checkExtra = Function('stubValidator', '_', 'uci', portHelpers + `
  return { validate: validateExtraPorts, normalize: normalizeExtraPorts };
`)(
  { apply: (type, value) => type === 'port' ? /^\d+$/.test(value) : /^\d+-\d+$/.test(value) },
  (text) => ({
    toString() { return text; },
    format(...args) {
      let i = 0;
      return String(text).replace(/%s/g, () => String(args[i++]));
    },
  }),
  { set: (...args) => extraWrites.push(args) }
);
assert.equal(checkExtra.validate('6002, 7000-7010'), true);
assert.notEqual(checkExtra.validate('6002, abc'), true);
assert.notEqual(checkExtra.validate('6002, 6002'), true);
assert.deepEqual(checkExtra.normalize(' 6002, 7000-7010 6002 '), ['6002', '7000-7010']);
assert(fields.find(f => f.name === 'main_node').values.some(v => v[0] === 'nil'));
assert.match(client, /current\?\.proxy_enabled === false/);
const tabs = [...client.matchAll(/\bs\.tab\('([^']+)'/g)].map(m => m[1]);
assert.deepEqual(tabs.slice(-3), ['control', 'dashboard', 'advanced']);
assert.equal(tabs.filter(t => t === 'advanced').length, 1);
assert(client.indexOf("s.tab('advanced'") < client.indexOf("s.taboption('advanced'"));
console.log('Proxy mode UI tests passed: main node before ports, off hides IPv6/dashboard, advanced tab last, saved values retained');

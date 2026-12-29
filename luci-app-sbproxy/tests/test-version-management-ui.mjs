import fs from 'node:fs';
import assert from 'node:assert/strict';

const source = fs.readFileSync(new URL('../htdocs/luci-static/resources/view/sbproxy/core.js', import.meta.url), 'utf8');
String.prototype.format = function(...args) { let i = 0; return this.replace(/%s/g, () => args[i++]); };
const calls = [];
let focused;
const E = (tag, attrs = {}, children = []) => {
  if (Array.isArray(children))
    assert.ok(children.every(child => child != null), 'Rendered children cannot include null or undefined');
  return {
    tag, attrs, children, value: attrs.value || '', disabled: attrs.disabled != null, hidden: attrs.hidden != null,
    dataset: {}, classList: { toggle() {} }, focus() { focused = this; },
    setAttribute(name, value) { this.attrs[name] = value; },
    get textContent() { return String(Array.isArray(this.children) ? this.children[0] ?? '' : this.children); }
  };
};
let failCheck = false;
const rpc = { declare: ({ method }) => async (...args) => {
  calls.push([method, ...args]);
  if (failCheck) throw Error('network');
  if (method === 'plugin_check_update') return { code: 0, latest_package_version: '1.0.1-r39', assets: [
    { filename: 'luci-app-sbproxy-1.0.1-r38.apk', package_version: '1.0.1-r38', relation: 'older' },
    { filename: 'luci-app-sbproxy-1.0.1-r39.apk', package_version: '1.0.1-r39', relation: 'current' }
  ] };
  if (method === 'core_check_update') return { code: 0, latest_package_version: '1.14.4', latest_alpha_package_version: '1.15.0-alpha.13', assets: [
    { filename: 'sing-box-1.14.4.apk', package_version: '1.14.4', relation: 'older' },
    { filename: 'sing-box-1.15.0-alpha.13.apk', package_version: '1.15.0-alpha.13', relation: 'newer' }
  ] };
  if (method === 'resources_get') return resourceState;
  if (method === 'resources_update') {
    resourceState = { ...resourceState, operation: { target: args[0], running: true } };
    return { accepted: true, operation: resourceState.operation };
  }
  return { code: 0 };
} };
let resourceState = { resources: [
  { type: 'geoip_cn', version: '20261112', source: 'https://example.invalid/geoip' },
  { type: 'geosite_cn', version: '', source: 'https://example.invalid/geosite' }
], operation: null };
const polls = [];
const loaded = [];
let modal, hasWrite = true;
const view = Function('rpc', 'view', 'ui', 'sbpUI', 'dom', 'E', '_', 'poll', 'L', 'window', source)(rpc,
  { extend: value => value },
  {
    showModal: (_title, children) => {
      assert.ok(Array.isArray(children) && children.every(child => child != null), 'Modal children cannot include null or undefined');
      modal = children;
    },
    hideModal() { modal = null; }
  },
  { loadStyles: name => loaded.push(name) },
  { content: (node, children) => {
    if (Array.isArray(children))
      assert.ok(children.every(child => child != null), 'Replaced children cannot include null or undefined');
    node.children = children;
  } }, E, s => s,
  { add: fn => polls.push(fn) },
  { resolveDefault: (promise, fallback) => promise.catch(() => fallback), hasViewPermission: () => hasWrite },
  { addEventListener() {} });
view.runOperation = async (operation, target) => operation(target, 'a'.repeat(32));
const root = view.render([{ code: 0, plugin_version: '1.0.1-r39', package_version: '1.15.0-alpha.12',
  manager_supported: true }, {}, resourceState]);
assert.deepEqual(loaded, ['sbproxy-management']);
const find = (node, predicate) => {
  if (Array.isArray(node)) return node.flatMap(child => find(child, predicate));
  if (!node || typeof node !== 'object') return [];
  return [...(predicate(node) ? [node] : []), ...find(node.children, predicate)];
};
const buttonWith = (node, text) => find(node, entry => entry.tag === 'button' && entry.textContent === text)[0];
const components = view.components.map(component => {
  const details = find(component.node, n => n.tag === 'details')[0];
  return {
    check: buttonWith(component.node, 'Check for updates'),
    other: details,
    select: find(details, n => n.tag === 'select')[0],
    install: buttonWith(details, 'Install'),
    upgrade: buttonWith(component.node, 'Update')
  };
});
assert.equal(find(root, n => n.tag === 'table').length, 0, 'Version and resource controls use summaries and lists');
assert(components.every(c => c.other.hidden && c.upgrade.hidden));

function installSelected(button, label) {
  assert.equal(button.textContent, label);
  const callsBeforeCancel = calls.length;
  button.attrs.click();
  const right = find(modal, n => typeof n.attrs?.class === 'string' && n.attrs.class.split(' ').includes('right'))[0];
  assert.ok(right, 'Confirmation modal must include a .right container for LuCI 23.05 Escape');
  assert.equal(right.children[0].attrs['data-modal-cancel'], '');
  assert.equal(right.children[0].textContent, 'Cancel');
  assert.equal(focused, right.children[0]);
  right.children[0].attrs.click();
  assert.equal(modal, null);
  assert.equal(focused, button);
  assert.equal(calls.length, callsBeforeCancel);
  button.attrs.click();
  buttonWith(modal, label).attrs.click();
}

// Plugin rollback and reinstall both use the plugin installer.
const [plugin, core] = components;
await plugin.check.attrs.click();
assert.equal(plugin.upgrade.hidden, true);
assert.deepEqual(plugin.select.children.map(option => option.attrs.value),
  ['luci-app-sbproxy-1.0.1-r39.apk', 'luci-app-sbproxy-1.0.1-r38.apk']);
installSelected(plugin.install, 'Reinstall');
assert.deepEqual(calls.at(-1).slice(0, 2), ['plugin_upgrade', 'luci-app-sbproxy-1.0.1-r39.apk']);
plugin.select.value = 'luci-app-sbproxy-1.0.1-r38.apk';
plugin.select.onchange();
installSelected(plugin.install, 'Roll back');
assert.deepEqual(calls.at(-1).slice(0, 2), ['plugin_upgrade', 'luci-app-sbproxy-1.0.1-r38.apk']);

// The recommendation follows the installed channel. History can still choose Stable.
await core.check.attrs.click();
assert.equal(core.upgrade.hidden, false);
installSelected(core.upgrade, 'Update');
assert.deepEqual(calls.at(-1).slice(0, 2), ['core_upgrade', 'sing-box-1.15.0-alpha.13.apk']);
core.select.value = 'sing-box-1.14.4.apk';
core.select.onchange();
installSelected(core.install, 'Roll back');
assert.deepEqual(calls.at(-1).slice(0, 2), ['core_rollback', 'sing-box-1.14.4.apk']);
view.operationBusy = true;
view.refreshButtons();
assert(components.every(c => c.check.disabled && c.install.disabled));
view.operationBusy = false;
view.refreshButtons();
failCheck = true;
await plugin.check.attrs.click();
assert.equal(plugin.other.hidden, true, 'Failed queries hide stale version selections');
assert.equal(plugin.check.textContent, 'Retry');
assert.equal(plugin.check.disabled, false);

// Resource versions and updates retain an independent busy state.
failCheck = false;
const resource = find(root, n => n.tag === 'details' && n.children[0]?.textContent === 'Resource Management')[0];
const rows = find(resource, n => n.tag === 'li');
assert.deepEqual(rows.map(row => row.children[0].children[0].textContent), ['China IP rules (IPv4 and IPv6)',
  'China domain rule set', 'sing-box dashboard', 'Yacd-meta', 'MetaCubeXD']);
const version = row => find(row, n => n.tag === 'span')[0].textContent;
assert.equal(version(rows[0]), '20261112');
assert.equal(version(rows[1]), '-');
assert.equal(find(rows[0], n => n.tag === 'a')[0].attrs.href, 'https://example.invalid/geoip');
assert.equal(find(rows[2], n => n.tag === 'a').length, 0);
const resourceButtons = find(resource, n => n.tag === 'button');
assert.equal(resourceButtons.length, 6);
assert.ok(buttonWith(resource, 'Update all'));
assert.equal(polls.length, 1);
view.operationBusy = true;
view.refreshButtons();
assert(resourceButtons.every(n => !n.disabled), 'Core busy state does not lock resource updates');
const resourceStatus = find(resource, n => n.tag === 'p' && n.attrs.role === 'status')[0];
await buttonWith(rows[1], 'Update').attrs.click();
assert.deepEqual(calls.filter(c => c[0] === 'resources_update').at(-1), ['resources_update', 'geosite_cn']);
assert(resourceButtons.every(n => n.disabled));
assert.equal(resourceStatus.textContent, 'China domain rule set — Updating…');
resourceState = { resources: [{ type: 'geosite_cn', version: '20261118141523' }],
  operation: { target: 'all', running: false, status: 4, failed: ['geoip_cn', 'yacd'] } };
await polls[0]();
assert(resourceButtons.every(n => !n.disabled));
assert.equal(version(rows[1]), '20261118141523');
assert.equal(resourceStatus.textContent, 'All resources — Some resources failed to update. Check the log for details. Failed resources: China IP rules (IPv4 and IPv6), Yacd-meta');

// Read-only and missing resource source URLs must omit optional nodes without null children.
hasWrite = false;
const roRoot = view.render([{ code: 0, plugin_version: '1.0.1-r39', package_version: '1.15.0-alpha.12',
  manager_supported: true }, {}, { resources: [{ type: 'geoip_cn', version: '20261112' }] }]);
const roResource = find(roRoot, n => n.tag === 'details' && n.children[0]?.textContent === 'Resource Management')[0];
assert.equal(find(roResource, n => n.tag === 'button').length, 0);
console.log('Version management UI: channel recommendations, rollback, busy state, retry, resource updates and LuCI 23.05 contracts passed');

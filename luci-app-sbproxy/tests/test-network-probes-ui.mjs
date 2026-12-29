import assert from 'node:assert/strict';
import fs from 'node:fs';

const status = fs.readFileSync(new URL('../htdocs/luci-static/resources/view/sbproxy/status.js', import.meta.url), 'utf8');
const nodes = fs.readFileSync(new URL('../htdocs/luci-static/resources/view/sbproxy/node.js', import.meta.url), 'utf8');
const runNodeLatencyBatches = Function(nodes.slice(nodes.indexOf('async function runNodeLatencyBatches'),
	nodes.indexOf('function allowInsecureConfirm')) + '\nreturn runNodeLatencyBatches;')();

const nodeIds = Array.from({ length: 19 }, (_, i) => `n${i}`);
for (const limit of [4, 16]) {
	const calls = [], updated = [];
	await runNodeLatencyBatches(nodeIds, 16, async (batch) => {
		calls.push(batch.length);
		assert.equal(updated.length, nodeIds.indexOf(batch[0]));
		return batch.length > limit ? { error: 'batch_too_large', node_batch_size: limit } : {
			results: batch.map((node) => ({ node, state: 'success' }))
		};
	}, (id, result) => updated.push(result?.node));
	assert.deepEqual(calls, limit === 4 ? [16, 4, 4, 4, 4, 3] : [16, 3]);
	assert.deepEqual(updated, nodeIds);
}
{
	const rows = [];
	await runNodeLatencyBatches(nodeIds, 4, async () => ({ error: 'probe_busy' }),
		(id, result, code) => rows.push([id, result, code]));
	assert.deepEqual(rows, nodeIds.map((id) => [id, null, 'probe_busy']));
}

String.prototype.format = function(...values) { return this.replace(/%s/g, () => String(values.shift())); };
function E(tag, attrs = {}, children = []) {
	if (typeof attrs !== 'object' || Array.isArray(attrs))
		[attrs, children] = [{}, attrs];
	return { tag, ...attrs, children, isConnected: true, dataset: { state: attrs['data-state'] },
		textContent: typeof children === 'string' ? children : '',
		addEventListener(event, handler) { this[event] = handler; },
		replaceChildren(...contents) { this.children = contents; } };
}
function find(node, predicate) {
	if (!node || typeof node !== 'object') return undefined;
	return predicate(node) ? node : (Array.isArray(node.children) ? node.children : [node.children])
		.map((child) => find(child, predicate)).find(Boolean);
}
function statusHarness(methods) {
	return Function('rpc', 'E', '_', 'L', 'window',
		status.slice(0, status.indexOf('return view.extend({'))
			+ '\nreturn { createProbeControls, renderNetworkDiagnostics, renderWebsiteChecks, renderProbeSettings };')(
			{ declare: ({ method }) => (...args) => methods[method](...args) }, E, (text) => text,
			{ resolveDefault: (promise, fallback) => promise.catch(() => fallback), env: {} },
			{ setTimeout, clearTimeout });
}

{
	let finish, calls = 0;
	const { createProbeControls, renderNetworkDiagnostics, renderWebsiteChecks } = statusHarness({ network_diagnostics: () => {
		calls++;
		return new Promise(resolve => { finish = resolve; });
	} });
	const controls = createProbeControls();
	const page = renderNetworkDiagnostics(controls);
	const button = find(page, (node) => node.tag === 'button');
	const testSites = find(renderWebsiteChecks(controls), (node) => node.tag === 'button');
	const table = find(page, (node) => node.tag === 'table');
	assert.equal(table.hidden, true);
	const pending = button.click();
	assert.equal(button.disabled, true);
	assert.equal(testSites.disabled, true);
	await button.click();
	await testSites.click();
	assert.equal(calls, 1);
	finish({ checks: [
		{ id: 'wan', state: 'unknown', reason: 'wan_unavailable' },
		{ id: 'dnsmasq', state: 'fail', reason: 'dnsmasq_redirect_missing' },
		{ id: 'tun', state: 'skip', reason: 'proxy_disabled' },
		{ id: 'proxy', state: 'pass', reason: 'proxy_http_response', http_code: 503 }
	] });
	await pending;
	assert.equal(button.disabled, false);
	assert.equal(testSites.disabled, false);
	assert.equal(table.hidden, false);
	const rows = find(table, (node) => node.tag === 'tbody').children;
	assert.deepEqual(rows.map((row) => row.children[1].children[0].textContent), ['Unknown', 'Failed', 'Skipped', 'Passed']);
	assert.match(rows[3].children[2].children[0], /HTTP 503/);
	assert.ok(find(page, (node) => node.tag === 'p' && Array.isArray(node.children) === false
		&& node.children.includes('affected LAN device')));
}

{
	const calls = [];
	const sites = ['baidu', 'bilibili', 'jd', 'google', 'github', 'youtube'];
	let saveError = false;
	const { createProbeControls, renderWebsiteChecks, renderProbeSettings } = statusHarness({
		probe_settings: async () => ({ low_memory: false }),
		probe_low_memory_set: async (enabled) => {
			if (saveError) throw new Error('read only');
			return { low_memory: enabled === '1' };
		},
		connection_check: async (site, offset) => {
			calls.push(offset);
			assert.equal(site, 'all');
			return { results: sites.slice(offset, offset + 2).map(site => ({ site, result: true, http_code: 503 })),
				next_offset: offset < 4 ? offset + 2 : null };
		}
	});
	const controls = createProbeControls();
	const page = renderWebsiteChecks(controls);
	const checkbox = find(renderProbeSettings(controls, false), (node) => node.type === 'checkbox');
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(checkbox.checked, false);
	checkbox.checked = true;
	await checkbox.change();
	assert.equal(checkbox.checked, true);
	saveError = true;
	checkbox.checked = false;
	await checkbox.change();
	assert.equal(checkbox.checked, true);
	await find(page, (node) => node.tag === 'button').click();
	assert.deepEqual(calls, [0, 2, 4]);
	const rows = find(page, (node) => node.tag === 'tbody').children;
	assert.deepEqual(rows.map((row) => row.children[1].children[0].textContent), Array(6).fill('HTTP 503'));
	const readonly = find(renderProbeSettings(createProbeControls(), true), (node) => node.type === 'checkbox');
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(readonly.disabled, true);
}

const acl = JSON.parse(fs.readFileSync(new URL('../root/usr/share/rpcd/acl.d/luci-app-sbproxy.json', import.meta.url), 'utf8'))['luci-app-sbproxy'];
assert.ok(acl.read.ubus['luci.sbproxy'].includes('network_diagnostics'));
assert.ok(acl.read.ubus['luci.sbproxy'].includes('probe_settings'));
assert.ok(!acl.read.ubus['luci.sbproxy'].includes('probe_low_memory_set'));
assert.ok(acl.write.ubus['luci.sbproxy'].includes('probe_low_memory_set'));

console.log('SBProxy testing preferences, progressive batches and diagnostics UI passed');

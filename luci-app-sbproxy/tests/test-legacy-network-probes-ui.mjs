// Replay timed replies from router-network-probes.sh with SBPROXY_LEGACY_PROBE_FIXTURES=1.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const fixturePath = process.argv[2];
assert.ok(fixturePath, 'Pass the stdout file from the compatibility fixture run');
const fixtures = new Map(fs.readFileSync(fixturePath, 'utf8').split('\n').filter((line) => line.startsWith('COMPAT_REPLY '))
	.map((line) => JSON.parse(line.slice('COMPAT_REPLY '.length))).map((fixture) => [fixture.name, fixture]));
const root = fileURLToPath(new URL('../..', import.meta.url));
const oldRevision = '1e43df66399ef3c6beb2080aa8b898f06dce1e18';
const oldSource = (page) => execFileSync('git', ['show', `${oldRevision}:luci-app-sbproxy/htdocs/luci-static/resources/view/sbproxy/${page}.js`], {
	cwd: root, encoding: 'utf8'
});
const nodes = oldSource('node');
const status = oldSource('status');
const between = (text, start, end) => {
	const offset = text.indexOf(start);
	assert.ok(offset >= 0, start);
	const finish = text.indexOf(end, offset);
	assert.ok(finish > offset, end);
	return text.slice(offset, finish);
};
String.prototype.format = function(value) { return this.replace('%s', String(value)); };

const nodeIds = Array.from({ length: 17 }, (_, i) => `n${i + 1}`);
function renderOldNodeRows(fixture) {
	assert.ok(fixture.ms < 20000, `Old node page would time out at ${fixture.ms}ms`);
	const source = between(nodes, 'const NODE_LATENCY_ROW_STATES', 'function getNodeLatencyStatusStyle') +
		between(nodes, 'function createNodeLatencyRowStateModel', 'function renderNodeSettings') + `
		const model = createNodeLatencyRowStateModel();
		const s = {
			setNodeLatencyRowState: model.set,
			setNodeLatencyRowStateFromProbeResult: model.setFromProbeResult,
			refreshNodeLatencyRow() {}
		};\n` + between(nodes, '\ts.handleNodeLatencyTests =', '\ts.handleNodeLatencyTest =') + `
		return s.handleNodeLatencyTests(ids).then(() => ids.map(id => getNodeLatencyStatusText(model.get(id))));`;
	return Function('_', 'callNodeLatencyTest', 'ids', source)((value) => value, (...args) => {
		assert.deepEqual(args, [nodeIds]);
		return Promise.resolve(fixture.reply);
	}, nodeIds);
}

const normalNodes = await renderOldNodeRows(fixtures.get('nodes-normal'));
assert.deepEqual(normalNodes, Array(17).fill('21 ms'));
const slowNodes = fixtures.get('nodes-low');
assert.equal(slowNodes.reply.results.length, 17);
assert.equal(slowNodes.reply.partial, true);
const displayedNodes = await renderOldNodeRows(slowNodes);
assert.ok(displayedNodes.includes('21 ms'));
assert.equal(displayedNodes.at(-1), 'Not tested');
assert.ok(!displayedNodes.includes('Invalid response'));

function E(tag, attrs = {}, children = []) {
	return { tag, ...attrs, children, style: { setProperty() {} } };
}
function find(node, predicate) {
	if (!node || typeof node !== 'object') return undefined;
	return predicate(node) ? node : (Array.isArray(node.children) ? node.children : [node.children])
		.map((child) => find(child, predicate)).find(Boolean);
}

const slowSites = fixtures.get('websites-low');
let oldTimer, resolveProbe;
const getConnectionStatus = Function('rpc', 'E', '_', 'dom', 'L', 'ui', 'window', 'cbi_update_table',
	between(status, 'const connectionSites', 'function getRuntimeLog') + '\nreturn getConnectionStatus;')(
		{ declare: (options) => {
			assert.deepEqual(options.params, ['site']);
			return (...args) => {
				assert.deepEqual(args, ['all']);
				return new Promise((resolve) => { resolveProbe = resolve; });
			};
		} }, E, (text) => text, { content: (node, contents) => { node.contents = contents; } },
		{ resolveDefault: (promise, fallback) => promise.catch(() => fallback) },
		{ createHandlerFn: (_view, fn) => fn },
		{ setTimeout: (handler, ms) => { oldTimer = { handler, ms }; }, clearTimeout() {} },
		(table, rows) => { table.rows = rows; });
const oldPage = getConnectionStatus();
const pending = find(oldPage, (node) => node.tag === 'button').click();
assert.equal(oldTimer.ms, 10000);
// Let the page's real timeout callback win if the backend reply missed that deadline.
if (slowSites.ms >= oldTimer.ms) oldTimer.handler();
resolveProbe(slowSites.reply);
await pending;
assert.equal(slowSites.reply.results.length, 6);
assert.equal(slowSites.reply.partial, true);
const siteRows = find(oldPage, (node) => node.tag === 'table').rows;
const displayed = siteRows.map((row) => row[2].contents);
assert.deepEqual(displayed.slice(0, 2), ['Success', 'Success']);
assert.ok(slowSites.reply.results.slice(0, 2).every((site) => site.http_code === 200));
assert.deepEqual(displayed.slice(-2), ['Failed', 'Failed']);
assert.ok(slowSites.reply.results.slice(-2).every((site) => !site.timed_out && site.tested === false));
assert.ok(slowSites.ms < oldTimer.ms, `Old status page timed out after ${slowSites.ms}ms`);

console.log(`Original 1.0.19-r1 pages displayed 17 nodes in ${fixtures.get('nodes-normal').ms}ms, ` +
	`slow node results in ${slowNodes.ms}ms and slow website results in ${slowSites.ms}ms`);

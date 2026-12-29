import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../htdocs/luci-static/resources/view/sbproxy/node.js', import.meta.url), 'utf8');
const between = (start, end) => source.slice(source.indexOf(start), source.indexOf(end));
const { getNodeSources, chooseNodeSource, filterNodeList, createNodeProbeController, NodePage, guardSubscriptionTouchRemoval } = Function('_', 'sb', 'L', 'uci', 'fs', 'window',
	between('async function runNodeLatencyBatches', 'function allowInsecureConfirm') +
	between('const NODE_LATENCY_ROW_STATES', 'function renderNodeSettings') +
	between('const MANUAL_SOURCE', 'function nodeButton') +
	between('function guardSubscriptionTouchRemoval', 'function renderSubscriptionSettings') +
	between('async function runSubscriptionUpdate', 'function formatNodeProtocol') +
	'\nreturn { getNodeSources, chooseNodeSource, filterNodeList, createNodeProbeController, NodePage, guardSubscriptionTouchRemoval };')(
		value => value, { calcStringMD5: value => value },
		{ resolveDefault: (promise, fallback) => promise.catch(() => fallback) },
		{ changes: async () => ({ sbproxy: [['set', 'subscription', 'subscription_url']] }) },
		{ exec: () => assert.fail('An unapplied draft must never start an update') },
		{ clearTimeout, getComputedStyle: () => ({ width: '44px' }) });

const a = 'https://main.example.invalid/list';
const b = 'https://backup.example.invalid/list';
const { sources, byId } = getNodeSources([a + '#主力订阅', a + '#Duplicate', b], [
	{ '.name': 'm', label: 'Manual' },
	{ '.name': 'a1', label: '香港 01 Ａ', grouphash: a },
	{ '.name': 'a2', label: '香港 01 Ａ', grouphash: a },
	{ '.name': 'b1', label: '香港备用', grouphash: b },
	{ '.name': 'orphan', label: 'Legacy', grouphash: 'removed' }
]);
assert.equal(sources.size, 3);
assert.equal(sources.get(a).title, '主力订阅');
assert.equal(sources.get(b).title, 'backup.example.invalid');
assert.equal(chooseNodeSource(sources, null, byId.get('a1')), a);
assert.equal(chooseNodeSource(sources, b, byId.get('a1')), b);
assert.equal(chooseNodeSource(sources, 'removed', byId.get('a1')), a);
assert.equal(chooseNodeSource(sources, 'removed', null), 'manual');
assert.deepEqual(filterNodeList(sources.get(a), ' 01 a ').map(node => node.id), ['a1', 'a2']);
assert.equal(byId.get('a1').duplicate, true);
assert.equal(byId.has('orphan'), false);
const sameTitle = getNodeSources([a + '#Shared', b + '#Shared'], []).sources;
assert.equal(sameTitle.get(a).title, 'Shared · 1');
assert.equal(sameTitle.get(b).title, 'Shared · 2');

let finish;
const calls = [], snapshots = [];
const ids = Array.from({ length: 9 }, (_, i) => 'n' + i);
const controller = createNodeProbeController(async () => ({ node_batch_size: 16 }), async (batch) => {
	calls.push(batch);
	if (batch.length > 4)
		return { error: 'batch_too_large', node_batch_size: 4 };
	if (calls.length === 2)
		await new Promise(resolve => { finish = resolve; });
	return { results: batch.map(node => node === 'n5' ? { node, error: { code: 'delay_timeout' } } : { node, latency_ms: 50 }) };
}, (job, id, complete) => snapshots.push({ ...job, id, complete }));
const job = controller.test(ids, 'main');
assert.equal(controller.active.total, 9);
assert.equal(controller.get('n0').state, 'queued');
assert.equal(await controller.test(['other'], 'single'), false);
while (!finish)
	await Promise.resolve();
assert.equal(controller.get('n0').state, 'testing');
assert.equal(controller.get('n4').state, 'queued');
finish();
await job;
assert.deepEqual(calls.map(batch => batch.length), [9, 4, 4, 1]);
assert.equal(controller.get('n5').state, 'timeout');
assert.equal(controller.get('n8').latency_ms, 50);
assert.equal(controller.active, null);
assert.equal(snapshots.at(-1).failures, 1);
assert.equal(snapshots.at(-1).done, 9);
assert.equal(snapshots.at(-1).batchSize, 4);
assert.equal(snapshots.at(-1).complete, true);

const offline = createNodeProbeController(async () => { throw new Error('offline'); }, async batch => {
	assert.ok(batch.length <= 4);
	return { error: 'probe_busy' };
}, () => {});
await offline.test(ids, 'main');
assert.ok(ids.every(id => offline.get(id).error?.code === 'probe_busy'));

const page = Object.assign(Object.create(NodePage.prototype), {
	busy: false, settingsDirty: true, pending: false, readonly: false, updateTicket: null,
	urls: [a], config: 'sbproxy', probes: { active: null }, settingsError: {}, settingsStatus: { dataset: {} }, status: { dataset: {} },
	syncControls() {}
});
await page.updateSubscriptions();
assert.equal(page.pending, false);
page.settingsDirty = false;
await page.updateSubscriptions();
assert.equal(page.pending, true);
assert.equal(page.busy, false);
const gestureHandlers = {};
const subscriptionList = { addEventListener: (type, handler) => { gestureHandlers[type] = handler; } };
const urlItem = {
	parentElement: subscriptionList,
	getBoundingClientRect: () => ({ top: 0, bottom: 44, right: 380 })
};
guardSubscriptionTouchRemoval(subscriptionList);
function tap(start, end, click, pointerType) {
	const event = { pointerType, pointerId: 1, isPrimary: true, clientY: 22, detail: 1, target: { closest: () => urlItem } };
	let prevented = false;
	gestureHandlers.pointerdown({ ...event, clientX: start });
	gestureHandlers.pointerup({ ...event, clientX: end });
	gestureHandlers.click({ ...event, clientX: click, stopImmediatePropagation() { prevented = true; } });
	return prevented;
}
assert.equal(tap(328, 328, 339, 'touch'), true);
assert.equal(tap(348, 328, 339, 'touch'), true);
assert.equal(tap(348, 348, 348, 'touch'), false);
assert.equal(tap(348, 348, 348, 'mouse'), false);
console.log('Node source, filtered probes, staged updates and accurate touch removal passed');

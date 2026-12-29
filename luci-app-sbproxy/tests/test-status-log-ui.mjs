import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../htdocs/luci-static/resources/view/sbproxy/status.js', import.meta.url), 'utf8');
String.prototype.format = function (...values) { return this.replace(/%s/g, () => values.shift()); };
const listeners = new Map();
const document = {
	hidden: false,
	addEventListener: (event, handler) => listeners.set(event, handler),
	removeEventListener: (event) => listeners.delete(event)
};
const calls = [], queue = [], rendered = [];
let refresh, interval, modal, focused;
function E(tag, attributes = {}, children = []) {
	if (typeof attributes !== 'object' || Array.isArray(attributes))
		[attributes, children] = [{}, attributes];
	if (Array.isArray(children))
		assert.ok(children.every((child) => child != null), 'Rendered children cannot include null or undefined');
	let text = typeof children === 'string' ? children : '';
	return {
		tag, ...attributes, children, dataset: {}, isConnected: true,
		get textContent() { return text; },
		set textContent(value) {
			text = value;
			if (tag === 'pre')
				rendered.push(value);
		},
		addEventListener(event, handler) { this[event] = handler; },
		focus() { focused = this; },
		appendChild(child) { this.children.push(child); },
		prepend(child) { this.children.unshift(child); }
	};
}
function find(node, predicate) {
	if (!node || typeof node !== 'object')
		return undefined;
	return predicate(node) ? node : Array.isArray(node.children) ?
		node.children.map((child) => find(child, predicate)).find(Boolean) : undefined;
}
const renderRuntimeLogs = Function('rpc', 'poll', 'L', 'E', '_', 'ui', 'uci', 'document',
	source.slice(0, source.indexOf('return view.extend({')) + '\nreturn renderRuntimeLogs;')(
	{ declare: ({ method }) => async (...args) => {
		calls.push([method, ...args]);
		const response = queue.shift() ?? { unchanged: true };
		if (response instanceof Error)
			throw response;
		return response;
	} },
	{
		add: (callback, seconds) => { refresh = callback; interval = seconds; },
		remove: () => { refresh = null; }
	},
	{ env: { pollinterval: 5 } }, E, (text) => text,
	{ showModal: (_title, children) => {
		assert.ok(Array.isArray(children) && children.every((child) => child != null), 'Modal children cannot include null or undefined');
		modal = { children };
	}, hideModal: () => { modal = null; } },
	{ get: () => 'warn' }, document
);
const logs = renderRuntimeLogs(false);
const picker = find(logs, (node) => node.id === 'sbp-log-source');
const clear = find(logs, (node) => node.tag === 'button');
const settle = () => new Promise((resolve) => setImmediate(resolve));
async function confirmClear() {
	clear.click();
	await find(modal, (node) => node.class?.includes('cbi-button-negative')).click();
}

// Closed logs neither register a polling callback nor issue a read.
assert.equal(refresh, undefined);
assert.deepEqual(calls, []);
queue.push({ token: 'first', text: 'first line\n' }, { unchanged: true });
logs.open = true;
logs.toggle();
await settle();
assert.equal(interval, 10);
await refresh();
assert.deepEqual(calls, [['log_tail', 'sbproxy', ''], ['log_tail', 'sbproxy', 'first']]);
assert.deepEqual(rendered, ['first line\n']);

// A hidden tab discards a late reply and retains the last displayed token.
let complete;
queue.push(new Promise((resolve) => { complete = resolve; }));
const inFlight = refresh();
document.hidden = true;
listeners.get('visibilitychange')();
complete({ token: 'hidden', text: 'stale hidden line' });
await inFlight;
const callsWhileHidden = calls.length;
await refresh();
assert.equal(calls.length, callsWhileHidden);
assert.deepEqual(rendered, ['first line\n']);
queue.push({ token: 'rotated', text: 'new line' });
document.hidden = false;
listeners.get('visibilitychange')();
await settle();
assert.deepEqual(calls.at(-1), ['log_tail', 'sbproxy', 'first']);
assert.equal(rendered.at(-1), 'new line');

// A switch reads the selected source and ignores the previous source's pending reply.
queue.push(new Promise((resolve) => { complete = resolve; }), { missing: true });
const beforeSwitch = refresh();
picker.value = 'sing-box-s';
picker.change();
await settle();
complete({ token: 'wrong', text: 'stale after switch' });
await beforeSwitch;
assert.deepEqual(calls.at(-1), ['log_tail', 'sing-box-s', '']);
assert.equal(rendered.at(-1), 'Log file does not exist.');
picker.value = 'sbproxy';
picker.change();
await settle();
assert.deepEqual(calls.at(-1), ['log_tail', 'sbproxy', 'rotated']);

// Clean log modal keeps Cancel as the first .right button for LuCI 23.05 Escape safety.
const callsBeforeCancel = calls.length;
clear.click();
const modalActions = find(modal, (node) => typeof node.class === 'string' && node.class.split(' ').includes('button-row'));
assert.ok(modalActions, 'Clean log modal must render a button-row container');
assert.ok(modalActions.class.split(' ').includes('right'), 'Clean log modal must include .right for LuCI 23.05 Escape');
const modalButtons = modalActions.children.filter((child) => child && typeof child === 'object' && child.tag === 'button');
assert.equal(modalButtons.length, 2);
assert.equal(modalButtons[0]['data-modal-cancel'], true);
assert.equal(modalButtons[0].textContent, 'Cancel');
assert.equal(focused, modalButtons[0]);
modalButtons[0].click();
assert.equal(modal, null);
assert.equal(focused, clear);
assert.equal(calls.length, callsBeforeCancel);

// Confirmed clear invalidates old replies. A failed clear keeps the visible log.
queue.push(new Promise((resolve) => { complete = resolve; }), { result: true }, { unchanged: true });
const beforeClear = refresh();
await confirmClear();
complete({ token: 'stale', text: 'stale before clear' });
await beforeClear;
await settle();
assert.equal(rendered.at(-1), 'Log is empty.');
assert.deepEqual(calls.at(-1), ['log_tail', 'sbproxy', '']);
queue.push({ result: false, error: 'log file is busy' }, new Error('network failure'));
await confirmClear();
assert.match(find(logs, (node) => node.textContent.includes('log file is busy')).textContent, /log file is busy/);
await refresh();
assert.match(find(logs, (node) => node.textContent.includes('network failure')).textContent, /network failure/);
assert.equal(rendered.at(-1), 'Log is empty.');
logs.open = false;
logs.toggle();
assert.equal(refresh, null);
assert.equal(listeners.has('visibilitychange'), false);
console.log('Status log UI regression passed: lazy polling, visibility, source switches, unchanged replies and clear races');

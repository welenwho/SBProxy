import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../htdocs/luci-static/resources/view/sbproxy/status.js', import.meta.url), 'utf8');
String.prototype.format = function (...values) { return this.replace(/%s/g, () => values.shift()); };
const document = { hidden: true };
const calls = [], queue = [], rendered = [];
let refresh, interval, clean;
const E = (tag, attributes, children) => {
  if (tag === 'button') clean = attributes.click;
  return { tag, attributes, children };
};
const getRuntimeLog = Function('view', 'rpc', 'poll', 'L', 'E', '_', 'dom', 'ui', 'document',
  source.replace('return view.extend({', 'return getRuntimeLog;\nview.extend({'))(null,
  { declare: ({ method }) => async (...args) => {
    calls.push([method, ...args]);
    const response = queue.shift();
    if (response instanceof Error) throw response;
    return response;
  } },
  { add: (callback, seconds) => { refresh = callback; interval = seconds; } },
  { env: { pollinterval: 5 }, resource: (path) => path }, E, (text) => text,
  { content: (_element, value) => rendered.push(value.children[0]) },
  { createHandlerFn: (_self, fn) => fn }, document);

getRuntimeLog({ option: '_sbproxy_logview' }, 'SBProxy');
assert.equal(interval, 10);
await refresh();
assert.deepEqual(calls, []);
document.hidden = false;
queue.push({ token: 'first', text: 'first line\n' }, { unchanged: true });
await refresh();
await refresh();
assert.deepEqual(calls, [['log_tail', 'sbproxy', ''], ['log_tail', 'sbproxy', 'first']]);
assert.deepEqual(rendered, ['first line']);

// Hiding an in-flight reply leaves the last visible token available on resume.
let complete;
queue.push(new Promise((resolve) => { complete = resolve; }));
const inFlight = refresh();
document.hidden = true;
complete({ token: 'hidden', text: 'new line' });
await inFlight;
await refresh();
assert.deepEqual(rendered, ['first line']);
document.hidden = false;
queue.push({ token: 'rotated', text: 'new line' });
await refresh();
assert.deepEqual(calls.at(-1), ['log_tail', 'sbproxy', 'first']);
assert.equal(rendered.at(-1), 'new line');

// The clear button invalidates old replies and exposes backend errors.
queue.push(new Promise((resolve) => { complete = resolve; }), { result: true });
const beforeClear = refresh();
await clean();
complete({ token: 'stale', text: 'stale before clear' });
await beforeClear;
assert.equal(rendered.at(-1), 'Log is empty.');
queue.push({ missing: true }, { result: false, error: 'log file is busy' }, new Error('network failure'));
await refresh();
assert.deepEqual(calls.at(-1), ['log_tail', 'sbproxy', '']);
assert.equal(rendered.at(-1), 'Log file does not exist.');
await clean();
assert.match(rendered.at(-1), /log file is busy/);
await refresh();
assert.match(rendered.at(-1), /network failure/);
console.log('Status log UI regression passed: hidden and visible polling, unchanged responses, rotation and clear races, error display');

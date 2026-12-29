import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../htdocs/luci-static/resources/view/sbproxy/node.js', import.meta.url), 'utf8');
const start = source.indexOf('o.onclick = function()', source.indexOf("'_update_subscriptions'"));
const end = source.indexOf("o = s.taboption('subscription', form.Button, '_remove_subscriptions'", start);
assert.ok(start >= 0 && end > start);
const installHandler = Function('o', 'fs', 'ui', 'location', 'E', '_', 'setTimeout', source.slice(start, end));
String.prototype.format = function (value) { return this.replace(/%[sd]/, value); };

for (const [code, stdout, expected] of [
	[0, '', ['reload']],
	[0, 'partial-mihomo\n', ['modal']],
	[1, '', ['error', 'reset']],
	[1, 'partial-mihomo\n', ['error', 'warning', 'reset']],
]) {
	const events = [];
	const option = { map: { reset() { events.push('reset'); } } };
	const element = (tag, attrs, children) => ({ tag, attrs, children });
	let close;
	const ui = {
		addNotification(_area, _message, level) { events.push(level || 'error'); },
		showModal(_title, parts) {
			events.push('modal');
			assert.match(parts[0].attrs, /Existing nodes.*were kept/);
			close = parts[1].children[0].attrs.click;
		},
	};
	const calls = [];
	installHandler(option, { exec: async (_path, params) => {
		calls.push(params);
		if (params[0] === '--start') return { code: 0, stdout: 'FixtureJob01\n' };
		return calls.length === 2 ? { code: 0, stdout: 'pending\n' } : { code, stdout };
	} }, ui,
		{ reload() { events.push('reload'); } }, element, text => text, resolve => resolve());
	await option.onclick();
	assert.deepEqual(events, expected);
	assert.deepEqual(calls, [['--start'], ['--status', 'FixtureJob01'], ['--status', 'FixtureJob01']]);
	if (close) {
		close();
		assert.equal(events.at(-1), 'reload');
	}
}

console.log('Subscription update notifications passed');

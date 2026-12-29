import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../htdocs/luci-static/resources/view/sbproxy/node.js', import.meta.url), 'utf8');
const { runSubscriptionUpdate, subscriptionUpdateFeedback } = Function('_',
	source.slice(source.indexOf('async function runSubscriptionUpdate'), source.indexOf('class NodePage')) +
	'\nreturn { runSubscriptionUpdate, subscriptionUpdateFeedback };')(text => text);

String.prototype.format = function (value) { return this.replace(/%[sd]/, value); };
const filename = '/etc/sbproxy/scripts/update_subscriptions.sh';
const ticket = 'FixtureJob01';

for (const [code, stdout, hasWarning] of [[0, '', false], [0, 'partial-mihomo\n', true], [1, '', false], [1, 'partial-mihomo\r\n', true]]) {
	const calls = [], tickets = [], delays = [];
	const result = await runSubscriptionUpdate(async (path, params) => {
		assert.equal(path, filename);
		calls.push(params);
		return [ { code: 0, stdout: ticket + '\n' }, { code: 0, stdout: 'pending\n' }, { code, stdout } ][calls.length - 1];
	}, ms => delays.push(ms), null, value => tickets.push(value));
	const feedback = subscriptionUpdateFeedback(result);
	assert.equal(Boolean(feedback.error), code !== 0);
	assert.equal(Boolean(feedback.warning), hasWarning);
	if (hasWarning)
		assert.match(feedback.warning, /Existing nodes.*were kept/);
	assert.deepEqual(calls, [['--start'], ['--status', ticket], ['--status', ticket]]);
	assert.deepEqual(tickets, [ticket]);
	assert.deepEqual(delays, [2000]);
}

const resume = await runSubscriptionUpdate(async (_path, params) => {
	assert.deepEqual(params, ['--status', ticket]);
	return { code: 0, stdout: '' };
}, () => assert.fail('Should not wait for a finished job'), ticket);
assert.equal(resume.code, 0);
await assert.rejects(runSubscriptionUpdate(async () => ({ code: 0, stdout: 'not a ticket' }), () => {}), /Invalid response/);
const running = await runSubscriptionUpdate(async () => ({ code: 2 }), () => {});
assert.match(subscriptionUpdateFeedback(running).error, /already running/);
console.log('Subscription background ticket, resume and feedback passed');

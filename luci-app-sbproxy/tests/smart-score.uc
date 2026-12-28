'use strict';
import {
	observe, observeSession, createSessionLogState, consumeSessionLogLine,
	resolveActiveNode, resolveRemoteAttributionTarget,
	observeSpeed, recordSpeeds, speedCandidates, score, eligibleNodes, decide
} from 'smart_score';
function assert(ok, message) { if (!ok) die(message); }
function close(value, expected) { return value > expected - 0.001 && value < expected + 0.001; }
const now = 10000;
const fast = observe(null, [80, 90, 100], now);
const slow = observe(null, [400, 410, 420], now);
const unstable = observe(null, [20, null, null], now);
const partial = observe(null, [80, 90, null], now);
assert(partial.healthy && partial.loss > 0.333 && partial.loss < 0.334, 'One failed target is one third loss');
assert(unstable.loss > 0.666 && unstable.loss < 0.667, 'Two failed targets are two thirds loss');
assert(observe(null, [], now).loss === 1.0, 'Empty observation is full loss');
assert(score(fast, now) < score(slow, now), 'Latency ranking');
assert(score(unstable, now) > score(slow, now), 'Unreliable nodes must not win');
assert(score(fast, now + 181) === 1000000000, 'Stale sample excluded');
let state = { fallback: 'fallback', switched: now - 200 };
const samples = { fast, slow };
assert(decide(state, samples, ['fast', 'slow'], 'fallback', now) === 'fast', 'Bootstrap');
assert(!decide(state, samples, ['fast', 'slow'], 'slow', now), 'First win held');
assert(!decide(state, samples, ['fast', 'slow'], 'slow', now + 60), 'Second win held');
assert(decide(state, samples, ['fast', 'slow'], 'slow', now + 120) === 'fast', 'Three wins switch');
state = { fallback: 'fallback', switched: now - 10 };
for (let i = 0; i < 3; i++) assert(!decide(state, samples, ['fast', 'slow'], 'slow', now), 'Cooldown');
let failed = observe(null, [null, null, null], now);
samples.slow = failed;
assert(!decide(state, samples, ['fast', 'slow'], 'slow', now), 'Single failure held');
samples.slow = observe(failed, [null, null, null], now + 1);
assert(decide(state, samples, ['fast', 'slow'], 'slow', now + 1) === 'fast', 'Failure bypasses cooldown');
assert(!decide(state, {}, ['fast', 'slow'], 'slow', now), 'All unavailable retain current');
assert(!decide(state, {fast}, ['fast'], 'slow', now), 'Unprobed current is not bootstrap');
const measured = {...fast, speed: 10000, speed_checked: now};
assert(score(measured, now) > score({...slow, speed: 10000000, speed_checked: now}, now), 'Throughput can outweigh latency');
assert(close(score({...fast, speed: 1048576, speed_checked: now}, now) - score(fast, now), 1000), 'Penalty is milliseconds per MiB');
assert(close(score({...fast, speed: 1, speed_checked: now}, now) - score(fast, now), 8000), 'Failed download penalty is capped');
assert(score({...fast, speed: 1, speed_checked: now}, now) < 1000000000, 'Failed speed probe is not node failure');
assert(score({...fast, speed: 1, speed_checked: now - 3600}, now) === score(fast, now), 'Bandwidth expires');
/* A distant node with high throughput must beat a near node with low throughput. */
const near = {...observe(null, [60, 60, 60], now), speed: 2 * 1048576, speed_checked: now};
const distant = {...observe(null, [250, 250, 250], now), speed: 20 * 1048576, speed_checked: now};
assert(score(distant, now) < score(near, now) * 0.75, 'Fast distant node wins clearly');

let speed_sample = observeSpeed(fast, 2 * 1048576, now);
assert(speed_sample.speed === 2 * 1048576 && speed_sample.speed_checked === now && speed_sample.latency === fast.latency, 'First download is recorded');
speed_sample = observeSpeed(speed_sample, 1048576, now + 1800);
assert(speed_sample.speed > 1398101 && speed_sample.speed < 1398102, 'Downloads are averaged by time');
assert(observeSpeed(speed_sample, 4 * 1048576, now + 1800 + 3600).speed === 4 * 1048576, 'Stale download is not averaged');
assert(observeSpeed(speed_sample, 0, now + 1900).speed === 1, 'Failed download is recorded');
let round = { fast: {...fast}, slow: {...slow} };
assert(!recordSpeeds(round, { fast: 0, slow: 0 }, now) && round.fast.speed_checked == null, 'All failed downloads are ignored');
assert(recordSpeeds(round, { fast: 0, slow: 1048576 }, now) && round.fast.speed === 1 && round.slow.speed === 1048576, 'Failure counts when a peer succeeds');

const pool = {
	active: {...observe(null, [100, 100, 100], now), speed: 1048576, speed_checked: now - 1800},
	known: {...observe(null, [200, 200, 200], now - 600), speed: 10 * 1048576, speed_checked: now - 7200},
	fresh: observe(null, [150, 150, 150], now - 300),
	newer: observe(null, [120, 120, 120], now - 60),
	hopeless: observe(null, [1500, 1500, 1500], now),
	down: observe(null, [null, null, null], now),
	stale: observe(null, [50, 50, 50], now - 1801)
};
const pool_nodes = keys(pool);
let picked = speedCandidates(pool, pool_nodes, 'active', now, 3);
assert(join(',', picked) === 'active,known,newer', 'Download round picks active, best known and lowest latency unmeasured: ' + join(',', picked));
pool.newer = {...pool.newer, speed: 1048576, speed_checked: now};
picked = speedCandidates(pool, pool_nodes, 'active', now, 3);
assert(join(',', picked) === 'active,known,fresh', 'Least recently measured node is explored: ' + join(',', picked));
assert(index(speedCandidates(pool, pool_nodes, 'active', now, 10), 'hopeless') < 0, 'Node that cannot win is not downloaded');
assert(join(',', speedCandidates(pool, pool_nodes, 'fallback', now, 2)) === 'known,fresh', 'Bootstrap has no active node to measure');
assert(!length(speedCandidates({ down: pool.down, stale: pool.stale }, ['down', 'stale'], 'down', now, 3)), 'Unhealthy and stale nodes are not downloaded');

const nodes = ['fast', 'slow'];
let bandwidth_samples = { fast, slow: {...slow, speed: 1, speed_checked: now} };
assert(length(eligibleNodes(bandwidth_samples, nodes, now)) === 2, 'Failed download must not exclude unmeasured candidates');
state = { fallback: 'fallback', switched: now - 200 };
for (let i = 0; i < 2; i++)
	assert(!decide(state, bandwidth_samples, eligibleNodes(bandwidth_samples, nodes, now), 'slow', now), 'Download failure still requires confirmation');
assert(decide(state, bandwidth_samples, eligibleNodes(bandwidth_samples, nodes, now), 'slow', now) === 'fast', 'Escape node with a failed download');
bandwidth_samples.slow = {...slow, speed: 1000000, speed_checked: now};
assert(join(',', eligibleNodes(bandwidth_samples, nodes, now)) === 'slow', 'Fresh successful downloads restrict candidates');
state = { fallback: 'fallback', switched: now - 200 };
for (let i = 0; i < 3; i++)
	assert(!decide(state, bandwidth_samples, eligibleNodes(bandwidth_samples, nodes, now), 'fast', now + i * 60), 'Unmeasured current is not replaced by a slower measured node');
const later = now + 3600;
const expired = { fast: {...fast, checked: later}, slow: {...slow, checked: later, speed: 1000000, speed_checked: now} };
assert(length(eligibleNodes(expired, nodes, later)) === 2, 'Expired download does not restrict candidates');
bandwidth_samples.fast = {...fast, speed: 2000000, speed_checked: now};
assert(length(eligibleNodes(bandwidth_samples, nodes, now)) === 2, 'Fresh successful downloads compared together');
bandwidth_samples.slow = {...bandwidth_samples.slow, healthy: false, failures: 2};
delete bandwidth_samples.fast.speed;
delete bandwidth_samples.fast.speed_checked;
const recovery_nodes = eligibleNodes(bandwidth_samples, nodes, now);
state = { fallback: 'fallback', switched: now - 10 };
assert(length(recovery_nodes) === 2 && decide(state, bandwidth_samples, recovery_nodes, 'slow', now) === 'fast', 'Outage recovery includes unmeasured healthy nodes');

/* A passing probe must not erase a real session timeout. */
let probed = observe(null, [360, 370, 380], now);
probed = observeSession(probed, true, now);
assert(probed.healthy && probed.failures === 0 && probed.session_failures === 1, 'Probe success keeps the session failure');
probed = observe(probed, [360, 370, 380], now + 60);
assert(probed.session_failures === 1, 'Another successful probe does not clear session failures');
state = { fallback: 'fallback', switched: now - 10 };
assert(!decide(state, { slow: probed, fast }, ['fast', 'slow'], 'slow', now + 60), 'One session cycle is held');
probed = observeSession(probed, true, now + 70);
assert(decide(state, { slow: probed, fast }, ['fast', 'slow'], 'slow', now + 70) === 'fast', 'Repeated session timeouts bypass cooldown');
probed = observeSession(probed, false, now + 80);
assert(probed.session_failures === 0, 'A clean cycle clears session failures');
assert(!decide({ fallback: 'fallback', switched: now - 10 }, { slow: {...probed, session_failures: 2, session_at: now - 181}, fast }, ['fast', 'slow'], 'slow', now), 'Stale session failure is not proof');

/* Fastest active node with passing probes + fresh speed must still fail over
 * once real sessions fail repeatedly (e.g. network is unreachable). */
let fast_failing = {...observe(null, [40, 45, 50], now), speed: 20 * 1048576, speed_checked: now};
fast_failing = observeSession(fast_failing, true, now);
fast_failing = observeSession(fast_failing, true, now + 10);
let unmeasured_backup = observe(null, [180, 190, 200], now + 10);
const fail_samples = { fast: fast_failing, backup: unmeasured_backup };
assert(score(fast_failing, now + 10) === 1000000000, 'Repeated session failures mark node unavailable');
const fail_eligible = eligibleNodes(fail_samples, ['fast', 'backup'], now + 10);
assert(index(fail_eligible, 'backup') >= 0, 'Session-failed measured node must not exclude healthy unmeasured backups');
state = { fallback: 'fallback', switched: now - 5 };
assert(decide(state, fail_samples, fail_eligible, 'fast', now + 10) === 'backup',
	'Fastest active node with repeated session failures switches to healthy backup');

/* Session log parsing: local dial unreachable, remote AnyTLS errors, and false-positive guards. */
let log = createSessionLogState();
assert(
	consumeSessionLogLine(log,
		'+0800 2026-12-28 15:00:01 ERROR [1001 4ms] connection: open connection to [2001:4860:4860::8888]:443 using outbound/hysteria2[node-a]: dial tcp [2001:4860:4860::8888]:443: connect: network is unreachable',
		{ active_node: 'node-b' }) === 'node-a',
	'Local dial network is unreachable attributes to explicit local outbound tag'
);
assert(
	consumeSessionLogLine(log,
		'+0800 2026-12-28 15:00:02 ERROR [1002 4ms] connection: open connection to 198.51.100.1:443 using outbound/vless[node-a]: dial tcp 198.51.100.1:443: connect: host is unreachable',
		{}) === 'node-a',
	'host is unreachable matched'
);
assert(
	consumeSessionLogLine(log,
		'+0800 2026-12-28 15:00:03 ERROR [1003 4ms] connection: open packet connection to [2001:4860::1]:443 using outbound/tuic[node-a]: dial udp: connect: no route to host',
		{}) === 'node-a',
	'no route to host matched on packet connection'
);
assert(
	consumeSessionLogLine(log,
		'+0800 2026-12-28 15:00:04 ERROR [1004 4ms] connection: open connection to [2001:4860::1]:443 using outbound/socks[node-a]: socks5: network unreachable',
		{}) === 'node-a',
	'SOCKS5 network unreachable matched'
);
assert(
	consumeSessionLogLine(log,
		'+0800 2026-12-28 15:00:05 ERROR [1005 4ms] connection: open connection to [2001:4860::1]:443 using outbound/socks[node-a]: socks5: host unreachable',
		{}) === 'node-a',
	'SOCKS5 host unreachable matched'
);

/* Real 192.168.4.1 warn-level AnyTLS remote error: remote outbound/direct[sbp-node-direct]
 * must not be treated as local outbound; attributes to unambiguous active node only. */
const real_anytls_warn = 'ERROR [3413323728 174ms] connection: connection download closed: remote: open connection to [2001:4860:482c:e00::]:443 using outbound/direct[sbp-node-direct]: dial tcp [2001:4860:482c:e00::]:443: connect: network is unreachable';
assert(
	consumeSessionLogLine(log, real_anytls_warn, { active_node: 'node-a' }) === 'node-a',
	'Real warn-level AnyTLS remote unreachable attributes to single unambiguous active node'
);
assert(
	consumeSessionLogLine(log, real_anytls_warn, { active_node: null }) === null,
	'Ambiguous multi-group warn-level remote error does not falsely blame a node'
);

/* At info level, conn_id correlates remote AnyTLS error directly to exact local outbound
 * even when active_node is null or differs (e.g. fixed non-smart routing node). */
assert(consumeSessionLogLine(log, 'INFO [3413323729 0ms] inbound/tun[tun-in]: inbound connection from 192.168.4.10:50000', {}) === null, 'INFO inbound updates context only');
assert(consumeSessionLogLine(log, 'INFO [3413323729 0ms] outbound/anytls[node-fixed]: outbound connection to [2001:4860:482c:e00::]:443', {}) === null, 'INFO outbound updates context only');
assert(
	consumeSessionLogLine(log,
		'ERROR [3413323729 174ms] connection: connection download closed: remote: open connection to [2001:4860:482c:e00::]:443 using outbound/direct[sbp-node-direct]: dial tcp [2001:4860:482c:e00::]:443: connect: network is unreachable',
		{ active_node: 'node-a' }) === 'node-fixed',
	'INFO conn_id correlation overrides active_node fallback'
);

/* Anti-false-positive checks: local direct, reject/block, client disconnect, probes, cross-conn. */
assert(
	consumeSessionLogLine(log,
		'ERROR [2001 2ms] connection: open connection to [2001:db8::1]:443 using outbound/direct[direct-out]: dial tcp [2001:db8::1]:443: connect: network is unreachable',
		{ active_node: 'node-a' }) === null,
	'Local direct-out unreachable must be ignored'
);
assert(
	consumeSessionLogLine(log,
		'ERROR [2002 20s] connection: connection download closed: read tcp 1.2.3.4:443: i/o timeout',
		{ active_node: 'node-a' }) === null,
	'Unattributed non-remote download timeout must not blame active node'
);
assert(consumeSessionLogLine(log, 'INFO [2003 0ms] inbound/tun[tun-in]: inbound connection from 192.168.4.10:50001', {}) === null, 'INFO direct inbound');
assert(consumeSessionLogLine(log, 'INFO [2003 0ms] outbound/direct[direct-out]: outbound connection to [2001:db8::1]:443', {}) === null, 'INFO direct outbound');
assert(
	consumeSessionLogLine(log, 'ERROR [2003 2ms] connection: connection download closed: connect: network is unreachable', { active_node: 'node-a' }) === null,
	'Direct-out mid-stream unreachable at info level must be ignored'
);
assert(
	consumeSessionLogLine(log, 'DEBUG [2004 0ms] router: connection closed: rejected', { active_node: 'node-a' }) === null,
	'Local reject debug log must be ignored'
);
assert(
	consumeSessionLogLine(log, 'ERROR [2005 0ms] inbound/tun[tun-in]: outbound/block[block-out]: rejected: network is unreachable', { active_node: 'node-a' }) === null,
	'Local block outbound must be ignored'
);
assert(
	consumeSessionLogLine(log, 'ERROR [2006 1s] connection: connection upload closed: read tcp 192.168.4.1:5330->192.168.4.10:51234: connection reset by peer', { active_node: 'node-a' }) === null,
	'Client connection reset must be ignored'
);
assert(
	consumeSessionLogLine(log, 'ERROR [2007 1s] connection: connection download closed: write tcp 192.168.4.1:5330->192.168.4.10:51234: broken pipe', { active_node: 'node-a' }) === null,
	'Client broken pipe must be ignored'
);
assert(
	consumeSessionLogLine(log, 'ERROR [2008 30s] connection: connection upload closed: read tcp 192.168.4.1:5330->192.168.4.10:51234: i/o timeout', { active_node: 'node-a' }) === null,
	'Client-side upload timeout without remote: must be ignored'
);
assert(
	consumeSessionLogLine(log, 'ERROR [2009 2.0s] outbound/vless[node-a]: dial tcp 192.0.2.2:443: network is unreachable', { active_node: 'node-a' }) === null,
	'Unrouted delay probe unreachable must be ignored'
);
assert(consumeSessionLogLine(log, 'INFO [2010 0ms] inbound/mixed[sbproxy-smart-probe-in]: inbound connection from 127.0.0.1:41829', {}) === null, 'Probe inbound tracked');
assert(
	consumeSessionLogLine(log,
		'ERROR [2010 4ms] connection: open connection to speed.cloudflare.com:443 using outbound/socks[node-a]: dial tcp: connect: network is unreachable',
		{ active_node: 'node-a' }) === null,
	'Probe inbound connection error must be ignored'
);
assert(
	consumeSessionLogLine(log,
		'ERROR [2011 4ms] connection: open connection to speed.cloudflare.com:443 using outbound/socks[node-a]: dial tcp: connect: network is unreachable',
		{ active_node: 'node-a', speed_probed_nodes: { 'node-a': true } }) === null,
	'Warn-level speed probe failure for speed-probed node must be ignored'
);
assert(
	consumeSessionLogLine(log,
		'ERROR [2012 4ms] connection: connection download closed: remote: open connection to speed.cloudflare.com:443 using outbound/direct[sbp]: connect: network is unreachable',
		{ active_node: 'node-a', speed_probed_nodes: { 'node-a': true } }) === null,
	'Warn-level remote speed probe failure must be ignored'
);
assert(consumeSessionLogLine(log, 'INFO [2013 0ms] outbound/vless[node-a]: outbound connection to a.example:443', {}) === null, 'Conn 2013 outbound');
assert(
	consumeSessionLogLine(log, 'ERROR [2014 2ms] connection: connection download closed: connect: network is unreachable', { active_node: 'node-a' }) === null,
	'Different conn_id must not inherit previous connection outbound'
);

/* Active node fallback unwrapping and protocol-aware remote: attribution. */
const multi_plan = {
	probe_tag: 'probe',
	node_types: {
		'welen-a': 'anytls',
		'welen-b': 'anytls',
		'happeny-a': 'socks',
		'happeny-b': 'wireguard'
	},
	external_node_types: { 'fixed-wg': 'wireguard' },
	groups: [
		{ tag: 'welen', nodes: ['welen-a', 'welen-b'], fallback: 'welen-fb' },
		{ tag: 'happeny', nodes: ['happeny-a', 'happeny-b'], fallback: 'happeny-fb' }
	]
};
assert(
	resolveActiveNode(multi_plan.groups[0], { welen: { now: 'welen-fb' }, 'welen-fb': { now: 'welen-a' } }) === 'welen-a',
	'resolveActiveNode unwraps group.fallback to member node'
);
assert(
	resolveActiveNode(multi_plan.groups[0], { welen: { now: 'welen-fb' } }) === null,
	'resolveActiveNode returns null when fallback has no active member'
);
assert(
	resolveRemoteAttributionTarget(multi_plan, {
		welen: { now: 'welen-a' },
		happeny: { now: 'happeny-a' }
	}) === 'welen-a',
	'Multi-group anytls + socks attributes remote: error to unique active anytls node'
);
assert(
	resolveRemoteAttributionTarget(multi_plan, {
		welen: { now: 'welen-fb' },
		'welen-fb': { now: 'welen-a' },
		happeny: { now: 'happeny-fb' },
		'happeny-fb': { now: 'happeny-b' }
	}) === 'welen-a',
	'Multi-group fallback unwrapping resolves unique active anytls node'
);
assert(
	resolveRemoteAttributionTarget({
		...multi_plan,
		node_types: { ...multi_plan.node_types, 'happeny-a': 'anytls' }
	}, {
		welen: { now: 'welen-a' },
		happeny: { now: 'happeny-a' }
	}) === null,
	'Two active anytls nodes across smart groups stay null to avoid misattribution'
);
assert(
	resolveRemoteAttributionTarget({
		...multi_plan,
		node_types: { ...multi_plan.node_types, 'happeny-a': 'anytls' }
	}, {
		welen: { now: 'welen-a' },
		happeny: { now: 'happeny-fb' }
	}) === null,
	'Unresolved group containing anytls candidates prevents ambiguous attribution'
);
assert(
	resolveRemoteAttributionTarget(multi_plan, {
		welen: { now: 'welen-a' },
		happeny: { now: 'happeny-fb' }
	}) === 'welen-a',
	'Unresolved non-anytls group does not block unique active anytls attribution'
);
assert(
	resolveRemoteAttributionTarget({
		...multi_plan,
		external_node_types: { 'fixed-anytls': 'anytls' }
	}, {
		welen: { now: 'welen-a' },
		happeny: { now: 'happeny-a' }
	}) === null,
	'Non-smart external anytls outbound blocks ambiguous remote: attribution'
);
assert(
	resolveRemoteAttributionTarget({
		...multi_plan,
		external_node_types: { 'welen-a': 'anytls' }
	}, {
		welen: { now: 'welen-a' },
		happeny: { now: 'happeny-a' }
	}) === 'welen-a',
	'External reference to the exact same active anytls node is not ambiguous'
);
assert(
	resolveRemoteAttributionTarget({
		probe_tag: 'probe',
		node_types: { 'happeny-a': 'socks', 'happeny-b': 'wireguard' },
		external_node_types: {},
		groups: [{ tag: 'happeny', nodes: ['happeny-a', 'happeny-b'], fallback: 'happeny-fb' }]
	}, {
		happeny: { now: 'happeny-a' }
	}) === null,
	'Single active non-anytls node with node_types is never blamed for remote: error'
);
/* Legacy smart.json without node_types keeps single-active-node fallback + fallback unwrap. */
const legacy_plan = {
	probe_tag: 'probe',
	groups: [
		{ tag: 'main-out', nodes: ['n1', 'n2'], fallback: 'fb' }
	]
};
assert(
	resolveRemoteAttributionTarget(legacy_plan, { 'main-out': { now: 'fb' }, fb: { now: 'n1' } }) === 'n1',
	'Legacy plan without node_types attributes single unwrapped active node'
);
assert(
	resolveRemoteAttributionTarget({
		probe_tag: 'probe',
		groups: [
			{ tag: 'g1', nodes: ['n1'], fallback: 'fb1' },
			{ tag: 'g2', nodes: ['n2'], fallback: 'fb2' }
		]
	}, { g1: { now: 'n1' }, g2: { now: 'n2' } }) === null,
	'Legacy plan without node_types keeps null across multiple distinct active nodes'
);

print('Smart selection scoring and switching passed\n');

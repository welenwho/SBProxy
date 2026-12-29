#!/usr/bin/ucode
'use strict';

import { readfile, open, popen, rename, unlink } from 'fs';
import { urlencode } from 'luci.http';
import { readRuntimeLogLines } from 'runtime_log';
import {
	observe, observeSession, createSessionLogState, consumeSessionLogLine,
	resolveActiveNode, resolveRemoteAttributionTarget,
	eligibleNodes, speedCandidates, recordSpeeds, decide
} from 'smart_score';

const plan_path = ARGV[0] || '/var/run/sbproxy/sing-box-c.json.smart.json';
const plan = json(readfile(plan_path));
if (!length(plan?.groups)) exit(0);
const base = sprintf('http://127.0.0.1:%d', plan.api_port);
const targets = [
	'https://www.gstatic.com/generate_204',
	'https://cp.cloudflare.com/generate_204',
	'https://www.apple.com/library/test/success.html'
];
const states = {};
function quote(value) { return "'" + replace(value, /'/g, "'\\''") + "'"; }
/* The API needs the dashboard secret when Yacd or MetaCubeXD shares it. */
const auth = plan.api_secret ? '-H ' + quote('Authorization: Bearer ' + plan.api_secret) + ' ' : '';
function run(command, allowed) {
	const fd = popen(command + ' 2>/dev/null');
	if (!fd) return null;
	const output = fd.read('all');
	const status = fd.close();
	return status === 0 || index(allowed || [], status) >= 0 ? output : null;
}
function api(path, data, selector_read) {
	const command = 'curl --noproxy ' + quote('*') + (selector_read ? " -fsS -w '\\n%{http_code}'" : ' -fsS') +
		' --connect-timeout 1 --max-time 4 ' + auth +
		(data ? '-X PUT -H ' + quote('Content-Type: application/json') + ' --data-binary ' + quote(sprintf('%J', data)) + ' ' : '') +
		quote(base + path);
	let result = run(command, selector_read ? [22] : null);
	if (result == null) return null;
	if (data) return true;
	if (selector_read) {
		const end = length(result) - 4;
		if (end < 0 || substr(result, end, 1) !== '\n') return null;
		const status = substr(result, end + 1);
		if (status === '404') return {};
		if (status !== '200') return null;
		result = substr(result, 0, end);
	}
	try { return json(result); } catch (e) { return null; }
}
function select(tag, node) { return api('/proxies/' + urlencode(tag), { name: node }); }
function selector(tag) {
	const result = api('/proxies/' + urlencode(tag), null, true);
	return result == null ? null : { now: result.now };
}
/* Keep only current selections. The core's response also lists every member. */
function selectorSnapshot() {
	const proxies = {};
	for (let group in plan.groups) {
		const live = selector(group.tag);
		if (!live) return null;
		if (live.now == null) continue;
		proxies[group.tag] = live;
		if (live.now === group.fallback && !proxies[group.fallback]) {
			const fallback = selector(group.fallback);
			if (!fallback) return null;
			proxies[group.fallback] = fallback;
		}
	}
	return proxies;
}
const log_path = plan.log_path || '/var/run/sbproxy/sing-box-c.log';
const probe_inbound = plan.probe_inbound || 'sbproxy-smart-probe-in';
let log_cursor = null;
let log_state = createSessionLogState();
let speed_probed_nodes = {};
function sessionFailures(active_node) {
	const failed = {};
	/* Delay and bandwidth probes use the same outbounds. Ignore probe inbound
	 * sessions and unrouted delay probes while attributing real user sessions. */
	const options = { active_node, probe_inbound, speed_probed_nodes };
	const cursor = readRuntimeLogLines(log_path, log_cursor, () => {
		log_state = createSessionLogState();
	}, (line) => {
		const node = consumeSessionLogLine(log_state, line, options);
		if (node) failed[node] = true;
	});
	if (cursor === false) return null;
	log_cursor = cursor;
	speed_probed_nodes = {};
	return failed;
}
function probe(state, node) {
	const delays = [];
	for (let url in targets) {
		const result = api('/proxies/' + urlencode(node) + '/delay?timeout=2000&url=' + urlencode(url));
		push(delays, result?.delay == null ? null : (result.delay > 0 ? result.delay : 1));
	}
	state.samples[node] = observe(state.samples[node], delays, time());
}
const speed_bytes = 4194304;
const speed_interval = 1800;
/* Time only the transfer after the first byte, so connection setup on a
 * distant node is not mistaken for low throughput. A node that cannot finish
 * within the time limit is measured from its partial download (curl 28). */
function speed(node) {
	if (!select(plan.probe_tag, node)) return null;
	const result = run('curl --noproxy ' + quote('') + ' --proxy ' +
		quote(sprintf('http://127.0.0.1:%d', plan.probe_port)) +
		' -fsS --connect-timeout 3 --max-time 8 --max-filesize ' + speed_bytes + ' -o /dev/null -w ' +
		quote('%{size_download} %{time_starttransfer} %{time_total}') + ' ' +
		quote('https://speed.cloudflare.com/__down?bytes=' + speed_bytes), [ 28 ]);
	if (!result) return null;
	const parts = split(trim(result), ' ');
	const size = +parts[0];
	return size >= 65536 ? size / max(0.05, +parts[2] - +parts[1]) : null;
}

const status_path = plan_path + '.status';
const status_tmp = status_path + '.tmp';
function publishStatus() {
	unlink(status_tmp);
	const file = open(status_tmp, 'wx');
	if (!file) return;
	const data = sprintf('%J\n', states);
	const written = file.write(data) === length(data) && file.seek(0);
	file.close();
	if (!written || !rename(status_tmp, status_path)) unlink(status_tmp);
}

let api_failures = 0;
while (true) {
	const started = time();
	let urgent = false;
	const proxies = selectorSnapshot();
	if (!proxies) {
		/* Report a lasting outage once, so a broken selector is visible in the log. */
		if (++api_failures === 6)
			warn(sprintf('Smart selection: Clash API at %s is unreachable; selection is paused.\n', base));
		sleep(5000);
		continue;
	}
	if (api_failures >= 6)
		warn('Smart selection: Clash API is reachable again.\n');
	api_failures = 0;
	const unambiguous_active = resolveRemoteAttributionTarget(plan, proxies);
	const all_sessions = sessionFailures(unambiguous_active);
	for (let group in plan.groups) {
		const live = proxies[group.tag];
		if (!live) continue;
		const state = states[group.tag] ||= { samples: {}, cursor: 0, switched: 0, bandwidth_at: 0, fallback: group.fallback };
		const current = live.now;
		const active_node = resolveActiveNode(group, proxies);
		/* Four rotating candidates plus the active node and challenger bound work per cycle. */
		const batch = [];
		if (active_node) push(batch, active_node);
		if (state.challenger && index(batch, state.challenger) < 0) push(batch, state.challenger);
		for (let i = 0; i < length(group.nodes) && i < 4; i++) {
			const node = group.nodes[state.cursor++ % length(group.nodes)];
			if (index(batch, node) < 0) push(batch, node);
		}
		for (let node in batch)
			probe(state, node);
		if (all_sessions) {
			for (let node in group.nodes) {
				const failed = !!all_sessions[node] && node !== plan.probe_tag && node !== group.fallback;
				if (!failed && !state.samples[node]?.session_failures) continue;
				state.samples[node] = observeSession(state.samples[node], failed, time());
			}
		}
		const now = time();
		if (group.bandwidth && now - state.bandwidth_at >= speed_interval) {
			/* Candidates may come from earlier rotations. Refresh their latency
			 * so a measured node can be compared in this cycle. */
			const results = {};
			for (let node in speedCandidates(state.samples, group.nodes, current, now, 3)) {
				if (time() - state.samples[node].checked > 120) probe(state, node);
				if (state.samples[node].healthy) {
					speed_probed_nodes[node] = true;
					results[node] = speed(node) || 0;
				}
			}
			/* Without any healthy candidate, retry on the next cycle. */
			if (length(results)) {
				recordSpeeds(state.samples, results, time());
				state.bandwidth_at = time();
			}
		}
		const decision_at = time();
		const eligible = group.bandwidth ? eligibleNodes(state.samples, group.nodes, decision_at) : group.nodes;
		const next = decide(state, state.samples, eligible, current, decision_at);
		if (next && select(group.tag, next)) {
			state.switched = time(); state.wins = 0; state.challenger = null;
			warn(sprintf('Smart selection: %s -> %s (%s)\n', current, next, group.tag));
		}
		if (state.samples[current]?.failures > 0 || state.samples[current]?.session_failures > 0 ||
		    (active_node && state.samples[active_node]?.session_failures > 0))
			urgent = true;
	}
	if (length(states)) publishStatus();
	const elapsed = time() - started;
	const delay = (urgent ? 10 : 60) - elapsed;
	sleep((delay > 0 ? delay : 1) * 1000);
}

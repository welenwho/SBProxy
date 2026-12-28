'use strict';

/* Kept independent of I/O so switching decisions can be replayed in tests. */
export function observe(previous, delays, now) {
	let ok = 0, total = 0, low = 100000, high = 0;
	for (let delay in delays) {
		if (delay == null || delay <= 0) continue;
		ok++; total += delay;
		if (delay < low) low = delay;
		if (delay > high) high = delay;
	}
	const latency = ok ? total * 1.0 / ok : 6000;
	const loss = length(delays) ? 1.0 - ok * 1.0 / length(delays) : 1.0;
	const old = previous || {};
	const delta = old.latency == null ? 0 : (latency > old.latency ? latency - old.latency : old.latency - latency);
	const spread = ok > 1 ? high - low : 0;
	return {
		...old, checked: now, healthy: ok >= 2,
		failures: ok >= 2 ? 0 : (old.failures || 0) + 1,
		/* A successful probe does not prove the node can finish a real TLS
		 * session. Keep session failures until a later cycle clears them. */
		session_failures: old.session_failures || 0,
		latency: old.latency == null ? latency : old.latency * 0.6 + latency * 0.4,
		jitter: old.jitter == null ? spread : old.jitter * 0.6 + (spread + delta) * 0.4,
		loss: old.loss == null ? loss : old.loss * 0.6 + loss * 0.4
	};
};

/* Real outbound failures are independent of the HTTPS probe. One cycle of
 * repeated dial, handshake timeout, or remote/network unreachable errors counts
 * as one session failure. */
export function observeSession(previous, failed, now) {
	const old = previous || {};
	const count = old.session_failures || 0;
	return {
		...old, checked: old.checked == null ? now : old.checked,
		session_at: now,
		session_failures: failed ? count + 1 : 0
	};
};

const SESSION_ERROR = /context deadline exceeded|i\/o timeout|connection timed out|handshake timeout|network is unreachable|network unreachable|host is unreachable|host unreachable|no route to host/i;
const NON_NODE_OUTBOUNDS = ['direct', 'block', 'dns', 'selector', 'urltest'];
/* Protocols in sing-box 1.14 whose client wraps server-side dial errors with
 * the literal "remote: " prefix (sing-anytls v0.0.11 session/session.go:243). */
const REMOTE_PREFIX_TYPES = ['anytls'];

export function resolveActiveNode(group, proxies) {
	let current = proxies?.[group.tag]?.now;
	if (current === group.fallback)
		current = proxies?.[group.fallback]?.now;
	if (!current || index(group.nodes, current) < 0)
		return null;
	return current;
};

/* Determine the unambiguous local node tag for unattributed "remote: " errors
 * at log_level=warn. When node_types is present, filter active nodes to
 * protocols that actually emit "remote: " and reject attribution if any other
 * non-smart outbound uses such a protocol. Legacy plans without node_types
 * fall back to single-active-node attribution. */
export function resolveRemoteAttributionTarget(plan, proxies) {
	const groups = plan?.groups || [];
	const probe_tag = plan?.probe_tag;
	const active = [];
	for (let group in groups) {
		const node = resolveActiveNode(group, proxies);
		if (node && node !== probe_tag && index(active, node) < 0)
			push(active, node);
	}
	if (!length(active))
		return null;

	const node_types = plan?.node_types;
	const has_node_types = type(node_types) === 'object' && length(keys(node_types)) > 0;
	if (!has_node_types)
		return length(active) === 1 ? active[0] : null;

	const remote_active = filter(active, (node) => node_types[node] in REMOTE_PREFIX_TYPES);
	if (length(remote_active) !== 1)
		return null;

	const target = remote_active[0];
	for (let group in groups) {
		if (resolveActiveNode(group, proxies))
			continue;
		for (let node in group.nodes)
			if (node !== target && node_types[node] in REMOTE_PREFIX_TYPES)
				return null;
	}
	const external_types = plan?.external_node_types;
	if (type(external_types) === 'object') {
		for (let tag, proto in external_types)
			if (tag !== target && proto in REMOTE_PREFIX_TYPES)
				return null;
	}
	return target;
};

function rememberConn(tracker, conn_id) {
	if (!conn_id || conn_id in tracker.conn_seen) return;
	tracker.conn_seen[conn_id] = true;
	push(tracker.conn_order, conn_id);
	while (length(tracker.conn_order) > 512) {
		const oldest = shift(tracker.conn_order);
		delete tracker.conn_seen[oldest];
		delete tracker.conn_outbound[oldest];
		delete tracker.conn_outbound_type[oldest];
		delete tracker.conn_inbound[oldest];
		delete tracker.conn_probe[oldest];
	}
}

export function createSessionLogState() {
	return {
		pending_node: null,
		pending_type: null,
		conn_seen: {},
		conn_outbound: {},
		conn_outbound_type: {},
		conn_inbound: {},
		conn_probe: {},
		conn_order: []
	};
};

/* Parse one sing-box log line and return the local proxy node tag if the line
 * reports a real user-session outbound failure, or null otherwise. */
export function consumeSessionLogLine(tracker, line, options) {
	if (type(line) !== 'string' || !length(line)) return null;
	const probe_inbound = options?.probe_inbound || 'sbproxy-smart-probe-in';
	const active_node = options?.active_node || null;
	const speed_probed_nodes = options?.speed_probed_nodes || {};

	const level_match = match(line, /(^|[ \t])(TRACE|DEBUG|INFO|WARN|ERROR|FATAL)[ \t]/);
	const level = level_match ? level_match[2] : null;
	const conn_match = match(line, /\[([0-9]+)[ \t]+[^\]]+\]/);
	const conn_id = conn_match ? conn_match[1] : null;

	/* Text after "remote: " is forwarded from the remote proxy server (e.g.
	 * AnyTLS), so any outbound[...] tag there belongs to the remote server,
	 * not to a local sing-box outbound. */
	const remote_idx = index(line, 'remote: ');
	const is_remote_error = remote_idx >= 0;
	const local_part = is_remote_error ? substr(line, 0, remote_idx) : line;

	const inbound_match = match(local_part, /inbound\/[A-Za-z0-9_-]+\[([^\]]+)\]/);
	const has_inbound = !!inbound_match || !!match(local_part, /inbound\//);
	const is_probe_inbound = inbound_match ? inbound_match[1] === probe_inbound : false;

	const outbound_match = match(local_part, /outbound\/([A-Za-z0-9_-]+)\[([^\]]+)\]/);
	const local_outbound_type = outbound_match ? outbound_match[1] : null;
	const local_outbound_tag = outbound_match ? outbound_match[2] : null;

	if (conn_id) {
		rememberConn(tracker, conn_id);
		if (is_probe_inbound)
			tracker.conn_probe[conn_id] = true;
		else if (has_inbound)
			tracker.conn_inbound[conn_id] = true;
		if (local_outbound_tag) {
			tracker.conn_outbound[conn_id] = local_outbound_tag;
			tracker.conn_outbound_type[conn_id] = local_outbound_type;
		}
	} else if (local_outbound_tag) {
		tracker.pending_node = local_outbound_tag;
		tracker.pending_type = local_outbound_type;
	}

	/* INFO/DEBUG/TRACE lines only supply connection context (local reject/block
	 * rules also log at DEBUG). Only WARN/ERROR/FATAL lines count as failures. */
	if (level && !(level in ['WARN', 'ERROR', 'FATAL']))
		return null;
	if (!match(line, SESSION_ERROR))
		return null;
	if (is_probe_inbound || (conn_id && tracker.conn_probe[conn_id]))
		return null;
	if (!is_remote_error && match(local_part, /(^|[^A-Za-z0-9_])(reject(ed)?|action:[ \t]*reject)([^A-Za-z0-9_]|$)/i))
		return null;

	const is_conn_open = !!match(local_part, /(^|[ \t])connection:[ \t]+(open (packet )?connection|listen packet connection)([ \t:]|$)/);
	const is_conn_download = !!match(local_part, /(^|[ \t])connection:[ \t]+connection download closed:/);
	const is_conn_upload = !!match(local_part, /(^|[ \t])connection:[ \t]+connection upload closed:/);
	const is_user_inbound = has_inbound || (conn_id && !!tracker.conn_inbound[conn_id]);

	let node = local_outbound_tag;
	let outbound_type = local_outbound_type;
	if (!node) {
		if (conn_id) {
			node = tracker.conn_outbound[conn_id] || null;
			outbound_type = tracker.conn_outbound_type[conn_id] || null;
		} else if (has_inbound) {
			node = tracker.pending_node;
			outbound_type = tracker.pending_type;
		}
	}

	/* A client-side upload timeout without "remote: " or an explicit local
	 * outbound tag reflects a LAN-side stall, not a proxy node failure. */
	if (is_conn_upload && !is_remote_error && !local_outbound_tag)
		return null;

	if (node) {
		if (outbound_type && outbound_type in NON_NODE_OUTBOUNDS)
			return null;
		const valid_session = is_user_inbound || is_conn_open ||
			(is_conn_download && (is_remote_error || !!conn_id));
		if (!valid_session)
			return null;
		if (speed_probed_nodes[node] && match(line, /speed\.cloudflare\.com:443/))
			return null;
		if (!conn_id) {
			tracker.pending_node = null;
			tracker.pending_type = null;
		}
		return node;
	}

	/* Unattributed remote-forwarded failure (e.g. AnyTLS at log_level=warn,
	 * where no INFO inbound/outbound lines precede "connection download closed:
	 * remote: ..."). Direct outbounds never wrap errors with "remote: ", and
	 * delay probes never log through ConnectionManager. Attribute only when a
	 * single active smart-group node is unambiguous and not a speed probe. */
	if (is_remote_error && (is_conn_download || is_conn_upload || is_conn_open || is_user_inbound)) {
		if (length(keys(speed_probed_nodes)) && match(line, /speed\.cloudflare\.com:443/))
			return null;
		if (active_node)
			return active_node;
	}

	return null;
};

const UNAVAILABLE = 1000000000;
const SPEED_FRESH = 3600;

function sessionFailed(sample, now) {
	return !!(sample && sample.session_at != null && now - sample.session_at <= 180 &&
		sample.session_failures >= 2);
}

function base(sample) {
	return sample.latency + sample.jitter * 0.25 + sample.loss * 3000;
}

/* Expected milliseconds to download 1 MiB, capped so one bad download costs
 * the same as a severe loss. A failed download is stored as speed 1. */
function penalty(speed) {
	return min(8000, 1048576000.0 / speed);
}

function downloaded(sample, now) {
	return sample?.speed > 1 && sample.speed_checked != null &&
		now - sample.speed_checked < SPEED_FRESH;
}

export function score(sample, now) {
	if (!sample || !sample.healthy || now - sample.checked > 180 || sessionFailed(sample, now))
		return UNAVAILABLE;
	const bandwidth = sample.speed > 0 && sample.speed_checked != null &&
		now - sample.speed_checked < SPEED_FRESH ? penalty(sample.speed) : 0;
	return base(sample) + bandwidth;
};

/* Average with the previous fresh success so one noisy download does not
 * decide alone. The harmonic mean averages download times, not rates. */
export function observeSpeed(previous, value, now) {
	const old = previous || {};
	let speed = 1;
	if (value > 0)
		speed = downloaded(old, now) ? 2.0 / (1.0 / old.speed + 1.0 / value) : value;
	return { ...old, speed, speed_checked: now };
};

/* A failure counts only when another node succeeded in the same round.
 * When every download fails, the test endpoint is the likely problem. */
export function recordSpeeds(samples, results, now) {
	let succeeded = false;
	for (let node, value in results)
		if (value > 0) succeeded = true;
	if (!succeeded) return false;
	for (let node, value in results)
		samples[node] = observeSpeed(samples[node], value, now);
	return true;
};

/* Pick nodes for one download round: the active node, the best previously
 * measured alternative, then the least recently measured healthy nodes.
 * A node whose latency alone loses to the best known score is skipped,
 * because no download result could make it win. */
export function speedCandidates(samples, nodes, current, now, limit) {
	const recent = filter(nodes, (node) => samples[node]?.healthy &&
		now - samples[node].checked <= 1800);
	const expected = (node) => base(samples[node]) + penalty(samples[node].speed);
	const known = filter(recent, (node) => samples[node].speed > 1);
	sort(known, (a, b) => expected(a) - expected(b));
	const picked = [];
	if (index(recent, current) >= 0) push(picked, current);
	for (let node in known) {
		if (node === current) continue;
		push(picked, node);
		break;
	}
	const ceiling = length(known) ? expected(known[0]) : UNAVAILABLE;
	const rest = filter(recent, (node) => index(picked, node) < 0 &&
		base(samples[node]) < ceiling);
	sort(rest, (a, b) => ((samples[a].speed_checked || 0) - (samples[b].speed_checked || 0)) ||
		base(samples[a]) - base(samples[b]));
	for (let node in rest) {
		if (length(picked) >= limit) break;
		push(picked, node);
	}
	return slice(picked, 0, limit);
};

/* Once any healthy node has a fresh successful download, compare only such
 * nodes. Unmeasured nodes carry no download penalty and would otherwise win
 * by default; failed downloads are excluded instead of pinning a node. */
export function eligibleNodes(samples, nodes, now) {
	const measured = filter(nodes, (node) => downloaded(samples[node], now) &&
		score(samples[node], now) < UNAVAILABLE);
	return length(measured) ? measured : nodes;
};

export function decide(state, samples, nodes, current, now) {
	let best = null, best_score = UNAVAILABLE;
	for (let node in nodes) {
		const value = score(samples[node], now);
		if (value < best_score) { best = node; best_score = value; }
	}
	if (!best || best === current) {
		state.challenger = null; state.wins = 0;
		return null;
	}
	const active = samples[current];
	/* Never treat stale/unprobed state as proof of failure. A fresh real
	 * session timeout or unreachable error is proof even when the lightweight
	 * probe still passes. */
	const failed = active && (
		(now - active.checked <= 180 && active.failures >= 2) ||
		sessionFailed(active, now)
	);
	const bootstrap = current === state.fallback;
	const current_score = score(active, now);
	if (bootstrap || failed) {
		state.challenger = null; state.wins = 0;
		return best;
	}
	if (!active?.healthy || now - active.checked > 180 ||
	    best_score > current_score * 0.75 || current_score - best_score < 75) {
		state.challenger = null; state.wins = 0;
		return null;
	}
	state.wins = state.challenger === best ? (state.wins || 0) + 1 : 1;
	state.challenger = best;
	return state.wins >= 3 && now - (state.switched || 0) >= 180 ? best : null;
};

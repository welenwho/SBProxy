import { readfile } from 'fs';

function assert(ok, message) {
	if (!ok) die(message);
}

function listEq(a, b) {
	if (type(a) !== 'array' || type(b) !== 'array' || length(a) !== length(b))
		return false;
	for (let i = 0; i < length(a); i++)
		if (a[i] !== b[i])
			return false;
	return true;
}

function hasRuleStrategy(rules) {
	for (let rule in (rules || [])) {
		if (rule.strategy != null)
			return true;
		if (type(rule.rules) === 'array' && hasRuleStrategy(rule.rules))
			return true;
	}
	return false;
}

function findIndex(arr, predicate) {
	for (let i = 0; i < length(arr); i++)
		if (predicate(arr[i], i))
			return i;
	return -1;
}

function serverByTag(cfg, tag) {
	for (let s in (cfg.dns?.servers || []))
		if (s.tag === tag)
			return s;
	return null;
}

const mode = ARGV[0];
const file = ARGV[1];
const cfg = json(readfile(file));
const rules = cfg.dns?.rules || [];

assert(!hasRuleStrategy(rules), `${mode}: must never emit deprecated dns.rules[].strategy`);

if (mode === 'custom') {
	// 1. google.example (route + ipv4_only): predefined NOERROR [AAAA, HTTPS] before route
	const gBlock = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'google.example' &&
		r.action === 'predefined' && r.rcode === 'NOERROR' &&
		listEq(r.query_type, ['AAAA', 'HTTPS'])
	);
	const gRoute = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'google.example' &&
		r.action === 'route' && r.server === 'cfg-proxy_dns-dns'
	);
	assert(gBlock >= 0 && gRoute > gBlock, 'custom: ipv4_only block must precede route');

	// 2. ipv6only.example (route + ipv6_only): predefined NOERROR [A, HTTPS] before route
	const v6Block = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'ipv6only.example' &&
		r.action === 'predefined' && r.rcode === 'NOERROR' &&
		listEq(r.query_type, ['A', 'HTTPS'])
	);
	const v6Route = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'ipv6only.example' &&
		r.action === 'route' && r.server === 'cfg-proxy_dns-dns'
	);
	assert(v6Block >= 0 && v6Route > v6Block, 'custom: ipv6_only block must precede route');

	// 3. legacy prefer_ipv4 / prefer_ipv6 ignored cleanly (no predefined, no strategy)
	assert(
		findIndex(rules, (r) => r.domain_suffix?.[0] === 'legacy-prefer.example' && r.action === 'predefined') === -1,
		'custom: legacy prefer_ipv4 must not emit predefined block'
	);
	assert(
		findIndex(rules, (r) => r.domain_suffix?.[0] === 'legacy-prefer.example' && r.action === 'route') >= 0,
		'custom: legacy prefer_ipv4 route must remain'
	);

	// 4. inverted rule + ipv4_only must use logical AND, never merge query_type into invert
	const invBlock = findIndex(rules, (r) =>
		r.type === 'logical' && r.mode === 'and' &&
		r.action === 'predefined' && r.rcode === 'NOERROR' &&
		listEq(r.rules?.[0]?.query_type, ['AAAA', 'HTTPS']) &&
		r.rules?.[1]?.domain_suffix?.[0] === 'invert.example' &&
		r.rules?.[1]?.invert === true
	);
	const invRoute = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'invert.example' &&
		r.invert === true && r.action === 'route'
	);
	assert(invBlock >= 0 && invRoute > invBlock, 'custom: inverted ipv4_only must use logical AND before route');
	assert(
		findIndex(rules, (r) => r.domain_suffix?.[0] === 'invert.example' && r.invert === true && r.query_type) === -1,
		'custom: query_type must not be merged into inverted rule'
	);

	// 5. match_response + ipv4_only: evaluate -> match_response predefined NOERROR -> match_response route
	const mrEval = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'resp.example' && r.action === 'evaluate'
	);
	const mrBlock = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'resp.example' && r.match_response === true &&
		r.action === 'predefined' && r.rcode === 'NOERROR' &&
		listEq(r.query_type, ['AAAA', 'HTTPS'])
	);
	const mrRoute = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'resp.example' && r.match_response === true &&
		r.action === 'route'
	);
	assert(mrEval >= 0 && mrBlock > mrEval && mrRoute > mrBlock,
		'custom: match_response ipv4_only must place block between evaluate and route');

	// 6. match_response + invert + ipv4_only: evaluate -> logical AND block -> inverted match_response route
	const mriEval = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'respinv.example' && r.action === 'evaluate'
	);
	const mriBlock = findIndex(rules, (r) =>
		r.type === 'logical' && r.mode === 'and' &&
		r.action === 'predefined' && r.rcode === 'NOERROR' &&
		r.rules?.[1]?.domain_suffix?.[0] === 'respinv.example' &&
		r.rules?.[1]?.match_response === true &&
		r.rules?.[1]?.invert === true
	);
	const mriRoute = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'respinv.example' &&
		r.match_response === true && r.invert === true && r.action === 'route'
	);
	assert(mriEval >= 0 && mriBlock > mriEval && mriRoute > mriBlock,
		'custom: match_response + invert ipv4_only ordering failed');

	// 7. existing query_type [A, AAAA, HTTPS] + ipv4_only splits into [AAAA, HTTPS] block and [A] route
	const qtBlock = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'qtsplit.example' &&
		r.action === 'predefined' && r.rcode === 'NOERROR' &&
		listEq(r.query_type, ['AAAA', 'HTTPS'])
	);
	const qtRoute = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'qtsplit.example' &&
		r.action === 'route' && listEq(r.query_type, ['A'])
	);
	assert(qtBlock >= 0 && qtRoute > qtBlock, 'custom: overlapping query_type must split cleanly');

	// 8. existing query_type [28] + ipv4_only emits only predefined NOERROR, no dead route
	const qtAllBlock = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'qtall.example' &&
		r.action === 'predefined' && r.rcode === 'NOERROR' &&
		listEq(r.query_type, [28])
	);
	const qtAllRoute = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'qtall.example' && r.action === 'route'
	);
	assert(qtAllBlock >= 0 && qtAllRoute === -1, 'custom: fully suppressed query_type must omit dead route');

	// 9. existing query_type [TXT] + ipv4_only must NOT falsely block AAAA/HTTPS
	assert(
		findIndex(rules, (r) => r.domain_suffix?.[0] === 'qttxt.example' && r.action === 'predefined') === -1,
		'custom: non-overlapping TXT query_type must not emit predefined block'
	);
	assert(
		findIndex(rules, (r) => r.domain_suffix?.[0] === 'qttxt.example' && r.action === 'route') >= 0,
		'custom: non-overlapping TXT route must remain'
	);

	// 10. ip_version=4 + ipv4_only must not emit conflicting block
	assert(
		findIndex(rules, (r) => r.domain_suffix?.[0] === 'ipv4ver.example' && r.action === 'predefined') === -1,
		'custom: ip_version=4 with ipv4_only must not emit dead block'
	);

	// 11. ip_version=6 + ipv4_only blocks only AAAA (not HTTPS)
	const v6VerBlock = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'ipv6ver.example' &&
		r.ip_version === 6 && r.action === 'predefined' && r.rcode === 'NOERROR' &&
		listEq(r.query_type, ['AAAA'])
	);
	assert(v6VerBlock >= 0, 'custom: ip_version=6 with ipv4_only must suppress only AAAA');

	// 12. action=evaluate + ipv4_only: predefined NOERROR before evaluate
	const evBlock = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'evalonly.example' &&
		r.action === 'predefined' && r.rcode === 'NOERROR'
	);
	const evAction = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'evalonly.example' && r.action === 'evaluate'
	);
	assert(evBlock >= 0 && evAction > evBlock, 'custom: evaluate ipv4_only block must precede evaluate');

	// 13. action=route-options with ONLY domain_strategy emits only predefined NOERROR (no empty route-options)
	const roOnlyBlock = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'roonly.example' &&
		r.action === 'predefined' && r.rcode === 'NOERROR'
	);
	const roOnlyAction = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'roonly.example' && r.action === 'route-options'
	);
	assert(roOnlyBlock >= 0 && roOnlyAction === -1, 'custom: strategy-only route-options must not emit empty route-options');

	// 14. action=route-options with rewrite_ttl + domain_strategy emits block before route-options
	const roTtlBlock = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'rottled.example' &&
		r.action === 'predefined' && r.rcode === 'NOERROR'
	);
	const roTtlAction = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'rottled.example' &&
		r.action === 'route-options' && r.rewrite_ttl === 60
	);
	assert(roTtlBlock >= 0 && roTtlAction > roTtlBlock, 'custom: route-options with TTL must emit block before route-options');

	// 15. action=reject with stale domain_strategy ignores domain_strategy
	assert(
		findIndex(rules, (r) => r.domain_suffix?.[0] === 'rej.example' && r.action === 'predefined') === -1,
		'custom: reject rule must ignore stale domain_strategy'
	);
	assert(
		findIndex(rules, (r) => r.domain_suffix?.[0] === 'rej.example' && r.action === 'reject') >= 0,
		'custom: reject rule must remain'
	);
} else if (mode === 'mainland-off') {
	assert(!cfg.dns.strategy, 'mainland-off: global dns.strategy must remain unset with ipv6_support=1');
	const mainDns = serverByTag(cfg, 'main-dns');
	assert(!mainDns.domain_resolver?.strategy, 'mainland-off: main-dns domain_resolver.strategy must stay unset');
	const divDns = filter(cfg.dns.servers, (s) => index(s.tag, 'diversion-') === 0);
	assert(length(divDns) === 1 && divDns[0].domain_resolver === 'default-dns', 'mainland-off: diversion dns keeps legacy default-dns');
	assert(findIndex(rules, (r) => r.action === 'predefined' && r.rcode === 'NOERROR') === -1,
		'mainland-off: must not emit any NOERROR suppression rules');
} else if (mode === 'mainland-on') {
	assert(!cfg.dns.strategy, 'mainland-on: global dns.strategy must stay unset to preserve domestic IPv6');
	const mainDns = serverByTag(cfg, 'main-dns');
	assert(mainDns.domain_resolver?.strategy === 'ipv4_only', 'mainland-on: main-dns domain_resolver must be ipv4_only');
	const chinaDns = serverByTag(cfg, 'china-dns');
	assert(chinaDns.domain_resolver?.strategy === 'prefer_ipv6', 'mainland-on: china-dns must preserve prefer_ipv6');
	const divDns = filter(cfg.dns.servers, (s) => index(s.tag, 'diversion-') === 0);
	assert(length(divDns) === 1 && divDns[0].domain_resolver?.strategy === 'ipv4_only',
		'mainland-on: diversion proxy dns server must set domain_resolver.strategy=ipv4_only');

	// Direct diversion group keeps IPv6 (no predefined NOERROR)
	assert(
		findIndex(rules, (r) => r.domain_suffix?.[0] === 'direct-group.example' && r.action === 'predefined') === -1,
		'mainland-on: direct diversion group must preserve IPv6'
	);
	assert(
		findIndex(rules, (r) => r.domain_suffix?.[0] === 'direct-group.example' && r.server === 'default-dns') >= 0,
		'mainland-on: direct diversion group route missing'
	);

	// Proxy diversion group has predefined NOERROR before route
	const divProxyBlock = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'proxy-group.example' &&
		r.action === 'predefined' && r.rcode === 'NOERROR' &&
		listEq(r.query_type, ['AAAA', 'HTTPS'])
	);
	const divProxyRoute = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'proxy-group.example' && r.action === 'route'
	);
	assert(divProxyBlock >= 0 && divProxyRoute > divProxyBlock,
		'mainland-on: proxy diversion group must block AAAA+HTTPS before route');

	// Inverted proxy diversion group uses logical AND
	const divInvBlock = findIndex(rules, (r) =>
		r.type === 'logical' && r.mode === 'and' &&
		r.action === 'predefined' && r.rcode === 'NOERROR' &&
		r.rules?.[1]?.domain_suffix?.[0] === 'inv-group.example' &&
		r.rules?.[1]?.invert === true
	);
	const divInvRoute = findIndex(rules, (r) =>
		r.domain_suffix?.[0] === 'inv-group.example' && r.invert === true && r.action === 'route'
	);
	assert(divInvBlock >= 0 && divInvRoute > divInvBlock,
		'mainland-on: inverted proxy diversion group must use logical AND');

	// Direct list keeps IPv6
	const directListRoute = findIndex(rules, (r) => r.rule_set === 'direct-domain' && r.server === 'china-dns');
	assert(directListRoute >= 0, 'mainland-on: direct-domain route missing');
	assert(findIndex(rules, (r) => r.rule_set === 'direct-domain' && r.action === 'predefined') === -1,
		'mainland-on: direct-domain must preserve IPv6');

	// Proxy list blocks AAAA+HTTPS before main-dns route, rejects only SVCB (64)
	const proxyListReject = findIndex(rules, (r) =>
		r.rule_set === 'proxy-domain' && r.action === 'reject' && listEq(r.query_type, [64])
	);
	const proxyListBlock = findIndex(rules, (r) =>
		r.rule_set === 'proxy-domain' && r.action === 'predefined' && r.rcode === 'NOERROR' &&
		listEq(r.query_type, ['AAAA', 'HTTPS'])
	);
	const proxyListRoute = findIndex(rules, (r) =>
		r.rule_set === 'proxy-domain' && r.action === 'route' && r.server === 'main-dns'
	);
	assert(proxyListReject >= 0 && proxyListBlock >= 0 && proxyListRoute > proxyListBlock,
		'mainland-on: proxy-domain must block AAAA+HTTPS before main-dns route');

	// Mainland tail ordering: geosite-cn -> HTTPS NOERROR -> evaluate -> geoip-cn -> AAAA NOERROR -> respond
	const geositeCn = findIndex(rules, (r) => r.rule_set === 'geosite-cn' && r.server === 'china-dns');
	const httpsBlock = findIndex(rules, (r) =>
		!r.rule_set && !r.domain_suffix && r.action === 'predefined' && r.rcode === 'NOERROR' &&
		listEq(r.query_type, ['HTTPS'])
	);
	const evalMain = findIndex(rules, (r) => !r.domain_suffix && r.action === 'evaluate' && r.server === 'main-dns');
	const geoipCn = findIndex(rules, (r) => r.rule_set === 'geoip-cn' && r.match_response === true && r.server === 'china-dns');
	const aaaaBlock = findIndex(rules, (r) =>
		!r.rule_set && !r.domain_suffix && r.action === 'predefined' && r.rcode === 'NOERROR' &&
		listEq(r.query_type, ['AAAA'])
	);
	const respondRule = findIndex(rules, (r) => r.match_response === true && r.action === 'respond');
	assert(geositeCn >= 0 && httpsBlock > geositeCn && evalMain > httpsBlock &&
		geoipCn > evalMain && aaaaBlock > geoipCn && respondRule > aaaaBlock,
		'mainland-on: mainland tail ordering failed (geosite-cn -> HTTPS block -> evaluate -> geoip-cn -> AAAA block -> respond)');
} else if (mode === 'mainland-ipv4-global') {
	assert(cfg.dns.strategy === 'ipv4_only', 'mainland-ipv4-global: ipv6_support=0 must set global dns.strategy=ipv4_only');
	assert(findIndex(rules, (r) => r.action === 'predefined' && r.rcode === 'NOERROR') === -1,
		'mainland-ipv4-global: ipv6_support=0 must not emit redundant per-rule NOERROR blocks');
} else if (mode === 'global-off') {
	assert(!cfg.dns.strategy, 'global-off: global dns.strategy must stay unset with ipv6_support=1');
	assert(!serverByTag(cfg, 'main-dns').domain_resolver?.strategy, 'global-off: main-dns domain_resolver.strategy must stay unset');
	assert(findIndex(rules, (r) => r.action === 'predefined' && r.rcode === 'NOERROR') === -1,
		'global-off: must not emit NOERROR suppression rules');
} else if (mode === 'global-on') {
	assert(!cfg.dns.strategy, 'global-on: global dns.strategy must stay unset so direct-domain keeps IPv6');
	assert(serverByTag(cfg, 'main-dns').domain_resolver?.strategy === 'ipv4_only',
		'global-on: main-dns domain_resolver must be ipv4_only');
	const directIdx = findIndex(rules, (r) => r.rule_set === 'direct-domain' && r.server === 'default-dns');
	const globalBlock = findIndex(rules, (r) =>
		!r.rule_set && r.action === 'predefined' && r.rcode === 'NOERROR' &&
		listEq(r.query_type, ['AAAA', 'HTTPS'])
	);
	assert(directIdx >= 0 && globalBlock > directIdx,
		'global-on: direct-domain must precede global AAAA+HTTPS NOERROR block');
} else {
	die('Unknown check mode: ' + mode);
}

print(mode + ': DNS strategy config assertions passed\n');

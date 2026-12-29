import fs from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const source = fs.readFileSync(fileURLToPath(new URL('../htdocs/luci-static/resources/view/sbproxy/client.js', import.meta.url)), 'utf8');
const start = source.indexOf("s.tab('routing_rule', _('Routing Rules'))");
const end = source.indexOf('/* Routing rules end */', start);
assert.ok(start >= 0 && end > start, 'Custom routing rule form missing');
const routing = source.slice(start, end);
assert.match(routing, /fwtool\.addMACOption\(ss, 'field_host', 'source_mac_address'/,
	'Source MAC selector must be in the routing rule Host/IP tab');
assert.match(routing, /<code>source_mac_address<\/code>/,
	'Default-rule matching description must mention the MAC constraint');
assert.match(source, /fwtool\.addMACOption\(ss, 'lan_ip_policy', 'lan_direct_mac_addrs'/,
	'Existing device-wide MAC policy must remain available');
const adapter = source.slice(source.indexOf('function firewallHostHints('), source.indexOf('function arrangeRouting('));
const firewallHostHints = Function(adapter + '\nreturn firewallHostHints;')();
const mac = '02:00:00:00:00:01';
const hints = { [mac]: { name: 'test host' } };
assert.deepEqual(firewallHostHints({ hosts: hints }), hints, 'Legacy helpers enumerate the raw hints');
const modern = firewallHostHints({
	hosts: hints,
	getMACHints() { return [[mac, this.hosts[mac].name]]; },
	getIPHints(family) { return [[family === 'ipv4' ? '192.0.2.1' : '2001:db8::1', this.hosts[mac].name]]; }
});
assert.deepEqual(Object.keys(modern), [mac], 'API methods must not appear as MAC entries in old LuCI');
assert.deepEqual(modern.getMACHints(), [[mac, 'test host']]);
assert.deepEqual(modern.getIPHints('ipv4'), [['192.0.2.1', 'test host']]);
console.log('Custom routing source MAC UI test passed');

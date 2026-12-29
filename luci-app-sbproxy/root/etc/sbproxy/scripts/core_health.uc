import { open, opendir, readfile, readlink } from 'fs';

export function requiredPorts(config) {
	let ports = [], seen = {};
	function add(port, protocol) {
		port = int(port);
		if (port < 1 || port > 65535) return;
		const key = protocol + ':' + port;
		if (!seen[key]) { seen[key] = true; push(ports, key); }
	}
	for (let inbound in config.inbounds || []) {
		if (!inbound.listen_port) continue;
		let protocols;
		if (inbound.type in ['hysteria', 'hysteria2', 'tuic'] || inbound.transport?.type === 'quic') protocols = ['udp'];
		else if (inbound.network) protocols = type(inbound.network) === 'array' ? inbound.network : [inbound.network];
		else if (inbound.type in ['direct', 'shadowsocks', 'naive']) protocols = ['tcp', 'udp'];
		else protocols = ['tcp'];
		for (let protocol in protocols) add(inbound.listen_port, protocol);
	}
	for (let service in config.services || []) {
		add(service.listen_port, 'tcp');
		if (service.stun?.enabled) add(service.stun.listen_port, 'udp');
	}
	return ports;
}

export function coreHealthPlan(instances, configs) {
	let required = [];
	for (let name in ['sing-box-c', 'sing-box-s']) {
		if (!instances[name]) continue;
		if (!configs[name]) die('Missing running core configuration: ' + name);
		push(required, { name, config: '/var/run/sbproxy/' + name + '.json', ports: requiredPorts(configs[name]) });
	}
	return { instances: required };
}

export function assessCoreHealth(plan, instances, inspect) {
	if (!length(plan.instances || [])) return { ok: false, error: 'No expected core instances' };
	let signature = [];
	for (let expected in plan.instances) {
		const instance = instances[expected.name];
		if (!instance?.running || int(instance.pid) <= 0)
			return { ok: false, error: expected.name + ' is not running' };
		const process = inspect(int(instance.pid), expected.config, expected.ports);
		if (!process) return { ok: false, error: expected.name + ' has no matching live core process' };
		for (let port in expected.ports)
			if (index(process.ports, port) === -1)
				return { ok: false, error: expected.name + ' has not opened ' + port };
		push(signature, expected.name + ':' + process.pid + ':' + process.start);
	}
	return { ok: true, signature: join(',', signature) };
}

function inspectCorePorts(prefix, required_ports) {
	let sockets = {};
	if (!length(required_ports)) return [];
	for (let protocol in ['tcp', 'tcp6', 'udp', 'udp6']) {
		const file = open(`${prefix}/net/${protocol}`, 'r');
		if (!file) continue;
		const transport = substr(protocol, 0, 3);
		let line;
		while ((line = file.read('line')) != null) {
			const fields = split(trim(line), /\s+/);
			if (length(fields) < 10 || (transport === 'tcp' && fields[3] !== '0A')) continue;
			const port = match(fields[1], /:([0-9A-Fa-f]+)$/);
			if (!port) continue;
			const key = transport + ':' + int(port[1], 16);
			if (index(required_ports, key) !== -1) sockets[fields[9]] = key;
		}
		file.close();
	}

	let ports = [];
	const dir = opendir(prefix + '/fd');
	if (!dir) return ports;
	let fd;
	while ((fd = dir.read()) != null) {
		const socket = match(readlink(prefix + '/fd/' + fd) || '', /^socket:\[([0-9]+)\]$/);
		const port = socket && sockets[socket[1]];
		if (port && index(ports, port) === -1) push(ports, port);
		if (length(ports) === length(required_ports)) break;
	}
	dir.close();
	return ports;
}

export function inspectCoreProcess(root, config, required_ports) {
	// procd may report ujail instead of sing-box itself.
	let pending = [root], seen = {};
	for (let count = 0; count < 64 && length(pending); count++) {
		const pid = shift(pending);
		if (seen[pid]) continue;
		seen[pid] = true;
		const prefix = '/proc/' + pid;
		const exe = readlink(prefix + '/exe') || '';
		const args = split(readfile(prefix + '/cmdline', 8192) || '', '\x00');
		if (match(exe, /\/sing-box$/) && index(args, config) !== -1) {
			const stat = readfile(prefix + '/stat', 4096) || '';
			const fields = split(trim(substr(stat, rindex(stat, ')') + 1)), /\s+/);
			if (!fields[19]) return null;
			return { pid, start: fields[19], ports: inspectCorePorts(prefix, required_ports) };
		}
		for (let child in split(trim(readfile(`${prefix}/task/${pid}/children`, 4096) || ''), /\s+/))
			if (int(child) > 0) push(pending, int(child));
	}
	return null;
}

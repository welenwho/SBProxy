#!/usr/bin/ucode
import { readfile } from 'fs';
import { connect } from 'ubus';
import { coreHealthPlan, assessCoreHealth, inspectCoreProcess } from 'core_health';

const service = connect()?.call('service', 'list', { name: 'sbproxy' });
if (type(service) !== 'object') die('Unable to read core service instances');
const instances = service.sbproxy?.instances || {};
if (ARGV[0] === 'snapshot') {
	let configs = {};
	for (let name in ['sing-box-c', 'sing-box-s']) {
		const file = readfile('/var/run/sbproxy/' + name + '.json');
		if (file) configs[name] = json(file);
	}
	print(sprintf('%J', coreHealthPlan(instances, configs)));
	exit(0);
}

const plan = json(readfile(ARGV[1]));
const result = assessCoreHealth(plan, instances, inspectCoreProcess);
if (!result.ok) die(result.error);
print(result.signature);

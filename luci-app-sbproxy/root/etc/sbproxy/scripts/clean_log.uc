'use strict';

import { log_names, trimRuntimeLog } from 'runtime_log';

const run_dir = ARGV[0] || '/var/run/sbproxy';
while (true) {
	for (let name in log_names) {
		const result = trimRuntimeLog(`${run_dir}/${name}.log`);
		if (result.error) warn(`SBProxy log cleaner: ${name}.log: ${result.error}\n`);
	}
	if (ARGV[1] === '--once') break;
	sleep(30000);
}

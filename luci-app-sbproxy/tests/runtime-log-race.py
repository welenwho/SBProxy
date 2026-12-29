"""Run with OpenWrt ucode. Inject appends and I/O faults at compaction boundaries."""
import os
import pathlib
import subprocess
import tempfile

SCRIPTS = pathlib.Path(__file__).resolve().parents[1] / 'root/etc/sbproxy/scripts'

# Only the cleaner's handle is wrapped. The append uses a separate process
# and a real O_APPEND descriptor, like the core's writer, without our lock.
FS_FIXTURE = r'''
import { error as fsError, lstat as fsLstat, open as fsOpen, stat as fsStat } from 'fs';
export const error = fsError, lstat = fsLstat, stat = fsStat;
const phase = getenv('LOG_TEST_PHASE');
export function open(path, mode) {
	const fd = fsOpen(path, mode);
	if (mode !== 'r+') return fd;
	let injected = false, wrote_prefix = false;
	function append() {
		assert(system(`printf 'ERROR [2 50ms] connection: connection download closed: remote: network is unreachable\n' >> "$LOG_TEST_PATH"`) === 0);
		injected = true;
	}
	return {
		fileno: () => fd.fileno(),
		lock: (mode) => fd.lock(mode),
		close: () => fd.close(),
		seek: (offset) => {
			const result = fd.seek(offset);
			if (phase === 'regrow-during-write' && wrote_prefix && !injected) {
				assert(system('cat "$LOG_TEST_REPLACEMENT" > "$LOG_TEST_PATH"') === 0);
				injected = true;
			}
			return result;
		},
		read: (size) => {
			if (size !== 32768) return fd.read(size);
			if (phase === 'short-read') return fd.read(size - 1);
			const text = fd.read(size);
			if (phase === 'append-during-read' && !injected) append();
			return text;
		},
		write: (text) => {
			if (phase === 'short-write' && !injected) {
				injected = true;
				return fd.write(substr(text, 0, 128));
			}
			const written = fd.write(text);
			wrote_prefix = true;
			if (phase === 'append-during-write' && !injected) append();
			return written;
		},
		truncate: (size) => phase === 'truncate-error' ? null : fd.truncate(size)
	};
};
'''

DRIVER = r'''
import { lstat, readfile } from 'fs';
import { readRuntimeLogLines, trimRuntimeLog } from 'runtime_log';
import { consumeSessionLogLine, createSessionLogState, observeSession, observe, decide } from 'smart_score';
const path = ARGV[0];
const phase = getenv('LOG_TEST_PHASE');
const original = readfile(path);
const inode = lstat(path).inode;
let tracker = createSessionLogState();
let events = [];
let cursor;
function sessionCycle() {
	events = [];
	cursor = readRuntimeLogLines(path, cursor, () => { tracker = createSessionLogState(); }, (line) => {
		const node = consumeSessionLogLine(tracker, line, { active_node: 'active' });
		if (node) push(events, node);
	});
}
sessionCycle();
assert(length(events) === 1, 'first failure sampled once');
let active = observeSession(observe(null, [50, 50, 50], 1), true, 1);
const backup = observe(null, [200, 200, 200], 1);
assert(!decide({}, {active, backup}, ['active', 'backup'], 'active', 1));
const result = trimRuntimeLog(path);
const appended = index(phase, 'append-') === 0;
const regrown = phase === 'regrow-during-write';
const fresh_event = appended || regrown;
assert(fresh_event ? result.busy && !result.error : !!result.error, sprintf('%J', result));
const actual = readfile(path);
const fresh = 'ERROR [2 50ms] connection: connection download closed: remote: network is unreachable\n';
const expected = regrown ? readfile(getenv('LOG_TEST_REPLACEMENT')) : original + (appended ? fresh : '');
assert(actual === expected, 'cleaner must preserve original bytes or leave the new generation intact');
assert(lstat(path).inode === inode);
sessionCycle();
assert(length(events) === int(fresh_event), 'new errors are counted once and retained errors are not replayed');
active = observeSession(active, length(events) > 0, 2);
assert(decide({}, {active, backup}, ['active', 'backup'], 'active', 2) === (fresh_event ? 'backup' : null),
       'switch only for a second real failure');
sessionCycle();
assert(length(events) === 0);
print(`${phase}: log intact, ${int(fresh_event)} new event, zero replay\n`);
'''

with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp)
    source = (SCRIPTS / 'runtime_log.uc').read_text()
    (root / 'runtime_log.uc').write_text(source.replace("from 'fs'", "from 'fixture_fs'"))
    (root / 'fixture_fs.uc').write_text(FS_FIXTURE)
    driver = root / 'driver.uc'
    driver.write_text(DRIVER)
    log = root / 'sing-box-c.log'
    replacement = root / 'external-log'
    replacement.write_text('ERROR [3 50ms] connection: connection download closed: remote: network is unreachable\n' +
                           'DEBUG burst filler\n' * 3300)
    phases = ('append-during-read', 'append-during-write', 'regrow-during-write',
              'short-read', 'short-write', 'truncate-error')
    for phase in phases:
        log.write_text('DEBUG burst filler\n' * 3250 +
                       'ERROR [1 50ms] connection: connection download closed: remote: network is unreachable\n')
        subprocess.run(['ucode', '-L', str(root), '-L', str(SCRIPTS), str(driver), str(log)],
                       env={**os.environ, 'LOG_TEST_PATH': str(log), 'LOG_TEST_PHASE': phase,
                            'LOG_TEST_REPLACEMENT': str(replacement)}, check=True)

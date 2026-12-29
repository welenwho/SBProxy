'use strict';

import { lstat, open, rename, writefile } from 'fs';
import { readRuntimeLogLines, runtimeLogTail, trimRuntimeLog } from 'runtime_log';

const path = ARGV[0] + '/sing-box-c.log';
let cursor, lines = [], resets = 0;
function readEvents() {
	lines = [];
	cursor = readRuntimeLogLines(path, cursor, () => { resets++; }, (line) => { push(lines, line); });
	return join('', lines);
}

assert(runtimeLogTail(path).missing);
writefile(path, 'start\n');
const writer = open(path, 'a');
function append(text) {
	assert(writer.write(text) === length(text));
	// Seeking flushes stdio in the ucode fs versions supported by OpenWrt.
	assert(writer.seek(0, 2));
}
const original = lstat(path).inode;
const flood = join('', map(split(sprintf('%0600d', 0), ''), () => 'debug message for burst testing\n'));
append(flood + flood + flood + 'already read\n');
assert(lstat(path).size > 51200);
assert(index(readEvents(), 'already read\n') >= 0);
const before = runtimeLogTail(path);
assert(length(before.text) <= 32768);
assert(runtimeLogTail(path, before.token).unchanged);
const lock = open(path, 'r+');
assert(lock.lock('xn'));
assert(runtimeLogTail(path).busy);
assert(readRuntimeLogLines(path, cursor, () => die('reset during trim'), () => die('read during trim')) === false);
lock.close();

append('unread error\npending');
assert(!trimRuntimeLog(path).error);
assert(lstat(path).inode === original && lstat(path).size <= 32864);
const after = runtimeLogTail(path, before.token);
assert(index(after.text, 'already read\nunread error\npending') >= 0);
assert(index(after.text, 'SBProxy log offset') < 0);
assert(readEvents() === 'unread error\n');
assert(readEvents() === '');
append(' error\n');
assert(readEvents() === 'pending error\n');

// A very long line cannot make either reader allocate the entire line.
append(sprintf('%090000d', 0));
assert(readEvents() === '');
assert(length(runtimeLogTail(path).text) === 32768);
assert(!trimRuntimeLog(path).error);
assert(length(runtimeLogTail(path).text) === 32768);
append('\nnext error\n');
assert(readEvents() === 'next error\n');

assert(!trimRuntimeLog(path, true).error);
assert(runtimeLogTail(path).text === '');
append('error after clean\n');
const before_clear = resets;
assert(readEvents() === 'error after clean\n');
assert(resets === before_clear + 1);
assert(lstat(path).inode === original);
writer.close();

// An external truncate can regrow before the smart reader next runs.
writefile(path, 'external generation starts here\n');
assert(readEvents() === 'external generation starts here\n');
writefile(path, 'external truncate into a longer file than the old cursor\n');
const before_rewrite = resets;
assert(readEvents() === 'external truncate into a longer file than the old cursor\n');
assert(resets === before_rewrite + 1);
const before_rotate = runtimeLogTail(path);
assert(rename(path, path + '.old'));
writefile(path, 'replacement inode\n');
assert(runtimeLogTail(path, before_rotate.token).text === 'replacement inode\n');
assert(readEvents() === 'replacement inode\n');
assert(readEvents() === '');

print(sprintf('Runtime log regression passed: %d-byte burst, <= 32768-byte tails, same-inode compaction/clear, no event replay, external truncate and replacement\n', length(flood) * 3));

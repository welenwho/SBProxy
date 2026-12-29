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

// Managed clear is detected even when the log regrows beyond the old
// offset with an identical prefix and identical bytes around the old cursor.
const same_tail = join('', map(split(sprintf('%012d', 0), ''), () => 'DEBUG same tail across generations\n'));
const old_text = 'DEBUG common prefix\n' + same_tail;
writefile(path, old_text);
assert(readEvents() === old_text);
const old_size = lstat(path).size;
assert(!trimRuntimeLog(path, true).error);
const appended = open(path, 'a');
const grown = old_text + 'ERROR after fast regrowth\n';
assert(appended.write(grown) === length(grown));
appended.close();
assert(lstat(path).size > old_size);
assert(readEvents() === grown);
assert(readEvents() === '');

// External truncation does not leave a generation marker. Detect fast
// regrowth with the prefix even if the bytes around the old cursor match.
writefile(path, 'DEBUG old prefix\n' + same_tail);
assert(readEvents() === 'DEBUG old prefix\n' + same_tail);
const before_rewrite = resets;
const external = 'ERROR new prefix\n' + same_tail + 'DEBUG later append\n';
writefile(path, external);
assert(readEvents() === external);
assert(resets === before_rewrite + 1);
assert(readEvents() === '');
const before_rotate = runtimeLogTail(path);
assert(rename(path, path + '.old'));
writefile(path, 'replacement inode\n');
assert(runtimeLogTail(path, before_rotate.token).text === 'replacement inode\n');
assert(readEvents() === 'replacement inode\n');
assert(readEvents() === '');

print(sprintf('Runtime log regression passed: %d-byte burst, <= 32768-byte tails, same-inode compaction/clear, no event replay, external truncate and replacement\n', length(flood) * 3));

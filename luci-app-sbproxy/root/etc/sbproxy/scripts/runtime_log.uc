'use strict';

import { error, lstat, open, stat } from 'fs';

export const log_names = ['sbproxy', 'sing-box-c', 'sing-box-s'];
const trim_at = 51200;
const keep_bytes = 32768;
const session_bytes = 65536;
const anchor_bytes = 64;

function identity(info) {
	return sprintf('%d:%d:%d', info.dev.major, info.dev.minor, info.inode);
}

function sameFile(info, id) {
	return info?.type === 'file' && identity(info) === id;
}

function openedInfo(path, file) {
	const info = stat('/proc/self/fd/' + file.fileno());
	if (info) return info;
	error();
	return lstat(path);
}

function openLog(path, writable) {
	const before = lstat(path);
	if (!before) {
		const message = error();
		return message === 'No such file or directory' ? { missing: true } : { error: message };
	}
	if (before.type !== 'file') return { error: 'not a regular log file' };
	const file = open(path, writable ? 'r+' : 'r');
	if (!file) return { error: error() || 'failed to open log file' };
	if (!file.lock(writable ? 'xn' : 'sn')) {
		const message = error();
		file.close();
		return message === 'Resource temporarily unavailable' || message === 'Operation would block' ?
			{ busy: true } : { error: message || 'failed to lock log file' };
	}
	const info = openedInfo(path, file);
	const id = identity(before);
	if (sameFile(info, id))
		return { file, info, id };
	file.close();
	return { busy: true };
}

function withLog(path, writable, callback) {
	const log = openLog(path, writable);
	if (!log.file) return log;
	const result = callback(log);
	log.file.close();
	return result;
}

function readAt(log, offset, bytes) {
	if (bytes <= 0) return '';
	if (!log.file.seek(offset)) return null;
	const text = log.file.read(bytes);
	return length(text) === bytes ? text : null;
}

/* Trim in place so appenders and ujail mounts keep their inode. This header
 * maps the retained bytes to their original offsets, including across trims. */
function readHeader(log) {
	const prefix = readAt(log, 0, min(log.info.size, 96));
	if (prefix == null) return false;
	const marker = match(prefix, /^SBProxy log offset (\d+) (\d+) ([01])\n/);
	log.start = marker ? length(marker[0]) : 0;
	log.epoch = marker ? int(marker[1]) : 0;
	log.base = marker ? int(marker[2]) : 0;
	log.partial = marker ? marker[3] === '1' : false;
	log.head = substr(prefix, log.start);
	return true;
}

function tail(log, offset, budget) {
	let start = max(offset, log.info.size - budget);
	let text = readAt(log, start, log.info.size - start);
	if (text == null) return null;
	const previous = start === log.start ? '' : readAt(log, start - 1, 1);
	if (previous == null) return null;
	let partial = start === log.start ? log.partial : previous !== '\n';
	if (partial) {
		const newline = index(text, '\n');
		if (newline >= 0 && newline + 1 < length(text)) {
			start += newline + 1;
			text = substr(text, newline + 1);
			partial = false;
		}
	}
	return { start, text, partial };
}

export function runtimeLogTail(path, previous) {
	return withLog(path, false, (log) => {
		if (!readHeader(log)) return { error: error() || 'failed to read log file' };
		const info = log.info;
		const token = sprintf('%s:%d:%d:%d:%d:%d', log.id, info.size, info.mtime, info.ctime, log.epoch, log.base);
		if (previous === token) return { unchanged: true };
		const chunk = tail(log, log.start, keep_bytes);
		if (!chunk) return { error: error() || 'failed to read log file' };
		let start = 0;
		/* A lone oversized line can start in the middle of a UTF-8 character. */
		while (start < length(chunk.text) && (ord(chunk.text, start) & 0xc0) === 0x80)
			start++;
		return { token, text: substr(chunk.text, start) };
	});
};

function writePrefix(log, data) {
	/* Seeking after the write flushes stdio on older ucode releases. */
	return log.file.seek(0) && log.file.write(data) === length(data) && log.file.seek(0);
}

export function trimRuntimeLog(path, clear) {
	return withLog(path, true, (log) => {
		const info = log.info;
		if (!clear && info.size < trim_at) return {};
		if (!readHeader(log)) return { error: error() || 'failed to read log file' };
		const chunk = clear ? { start: log.start, text: '', partial: false } : tail(log, log.start, keep_bytes);
		if (!chunk) return { error: error() || 'failed to read log file' };
		const epoch = clear ? max(time(), log.epoch + 1) : log.epoch;
		const base = clear ? 0 : log.base + chunk.start - log.start;
		const header = sprintf('SBProxy log offset %d %d %d\n', epoch, base, int(chunk.partial));
		const data = header + chunk.text;
		const bytes = length(data);
		const original = bytes <= info.size ? readAt(log, 0, bytes) : '';
		const guard_size = max(0, min(anchor_bytes, info.size - bytes));
		const guard_at = info.size - guard_size;
		const guard = readAt(log, guard_at, guard_size);
		if (original == null || guard == null) return { error: error() || 'failed to save log prefix' };
		const before = lstat(path);
		if (!sameFile(before, log.id) || before.size !== info.size ||
		    before.mtime !== info.mtime || before.ctime !== info.ctime)
			return { busy: true };

		/* A short manual clear can truncate directly. Writing a header
		 * beyond its old EOF could overwrite a simultaneous append. */
		if (bytes > info.size)
			return log.file.truncate(0) ? {} : { error: error() || 'failed to clear log file' };

		const written = writePrefix(log, data);
		const write_error = written ? null : error() || 'failed to write retained log';
		/* A non-cooperating truncate can regrow on the same inode. Avoid
		 * applying the old tail or rollback data to that new generation. */
		const prefix = written ? readAt(log, 0, length(header)) : null;
		const suffix = readAt(log, guard_at, guard_size);
		const replaced = (prefix != null && prefix !== header) || (suffix != null && suffix !== guard);
		const after = lstat(path);
		const current = sameFile(after, log.id);
		const stable = current && after.size === info.size && prefix === header && suffix === guard;
		if (written && stable && log.file.truncate(bytes)) return {};

		/* The core uses O_APPEND and does not take our lock. A detected
		 * append stays at its original offset. Restore the prefix and let
		 * the next scheduled check retry instead of truncating new data. */
		const trim_error = write_error || (stable ? error() || 'failed to truncate log file' : null);
		const target = current ? after : openedInfo(path, log.file);
		if (!replaced && (!sameFile(target, log.id) || (target.size >= info.size && !writePrefix(log, original))))
			return { error: 'failed to restore original log prefix' };
		return trim_error ? { error: trim_error } : { busy: true };
	});
};

/* Read only fresh, complete records. Compare the consumed prefix and the
 * bytes at the cursor to detect external same-inode truncation and regrowth. */
export function readRuntimeLogLines(path, cursor, reset, consume) {
	const result = withLog(path, false, (log) => {
		if (!readHeader(log)) return false;
		const end = log.base + log.info.size - log.start;
		const offset = cursor?.offset ?? log.base;
		const anchor = cursor?.anchor || '';
		let position = log.start + offset - log.base;
		if (cursor && (cursor.id !== log.id || cursor.epoch !== log.epoch ||
		    log.base < cursor.base || offset > end || offset < log.base ||
		    (cursor.base === log.base && substr(log.head, 0, length(cursor.head)) !== cursor.head) ||
		    (length(anchor) && position - length(anchor) >= log.start &&
		     readAt(log, position - length(anchor), length(anchor)) !== anchor))) {
			reset();
			position = log.start;
		}
		const chunk = tail(log, position, session_bytes);
		if (!chunk) return false;
		if (chunk.start > position || log.info.size - position > session_bytes)
			reset();
		/* Iterate without allocating an array of every log line. A fragment
		 * at the end is left unread until its newline arrives. */
		position = chunk.start;
		replace(chunk.text, /[^\n]*\n/g, (line) => {
			position += length(line);
			if (!chunk.partial) consume(line);
			return '';
		});
		const anchor_size = min(anchor_bytes, position - log.start);
		return {
			id: log.id, epoch: log.epoch, base: log.base, offset: log.base + position - log.start,
			head: substr(log.head, 0, position - log.start),
			anchor: readAt(log, position - anchor_size, anchor_size)
		};
	});
	if (result?.missing) {
		reset();
		return null;
	}
	return result?.busy || result?.error ? false : result;
};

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
	const info = stat('/proc/self/fd/' + file.fileno()) || lstat(path);
	const id = identity(before);
	if (info?.type === 'file' && id === identity(info))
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
	return log.file.seek(offset) ? log.file.read(bytes) : null;
}

/* Trim in place so appenders and ujail mounts keep their inode. This header
 * maps the retained bytes to their original offsets, including across trims. */
function readHeader(log) {
	const prefix = readAt(log, 0, min(log.info.size, 96));
	const marker = match(prefix || '', /^SBProxy log offset (\d+) (\d+) ([01])\n/);
	log.start = marker ? length(marker[0]) : 0;
	log.epoch = marker ? int(marker[1]) : 0;
	log.base = marker ? int(marker[2]) : 0;
	log.partial = marker ? marker[3] === '1' : false;
}

function tail(log, offset, budget) {
	let start = max(offset, log.info.size - budget);
	let text = readAt(log, start, log.info.size - start);
	if (text == null) return null;
	let partial = start === log.start ? log.partial : readAt(log, start - 1, 1) !== '\n';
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
		readHeader(log);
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

export function trimRuntimeLog(path, clear) {
	return withLog(path, true, (log) => {
		if (!clear && log.info.size < trim_at) return {};
		readHeader(log);
		const chunk = clear ? { start: log.start, text: '', partial: false } : tail(log, log.start, keep_bytes);
		if (!chunk) return { error: error() || 'failed to read log file' };
		const epoch = clear ? max(time(), log.epoch + 1) : log.epoch;
		const base = clear ? 0 : log.base + chunk.start - log.start;
		const data = sprintf('SBProxy log offset %d %d %d\n', epoch, base, int(chunk.partial)) + chunk.text;
		/* The core appends without this lock, so keep the copy/truncate
		 * window short. Seeking flushes buffered writes before truncation. */
		if (!log.file.seek(0) || log.file.write(data) !== length(data) ||
		    !log.file.seek(0) || !log.file.truncate(length(data)))
			return { error: error() || 'failed to trim log file' };
		return {};
	});
};

/* Read only fresh, complete records. The short anchor detects a same-inode
 * truncate and regrowth by an external writer before the next selection cycle. */
export function readRuntimeLogLines(path, cursor, reset, consume) {
	const result = withLog(path, false, (log) => {
		readHeader(log);
		const end = log.base + log.info.size - log.start;
		let offset = cursor?.offset ?? log.base;
		const anchor = cursor?.anchor || '';
		let position = log.start + offset - log.base;
		if (cursor && (cursor.id !== log.id || cursor.epoch !== log.epoch ||
		    offset > end || offset < log.base ||
		    (length(anchor) && position - length(anchor) >= log.start &&
		     readAt(log, position - length(anchor), length(anchor)) !== anchor))) {
			reset();
			offset = log.base;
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
			id: log.id, epoch: log.epoch, offset: log.base + position - log.start,
			anchor: readAt(log, position - anchor_size, anchor_size)
		};
	});
	if (result?.missing) {
		reset();
		return null;
	}
	return result?.busy || result?.error ? false : result;
};

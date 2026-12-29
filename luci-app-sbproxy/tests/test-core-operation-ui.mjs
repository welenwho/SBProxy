import fs from 'node:fs';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';

const source = fs.readFileSync(new URL('../htdocs/luci-static/resources/view/sbproxy/core.js', import.meta.url), 'utf8');
const sortSource = source.slice(source.indexOf('function sortCoreAssets('), source.indexOf('\n}', source.indexOf('function sortCoreAssets(')) + 2);
const sortAssets = Function(sortSource + '; return sortCoreAssets;')();
assert.deepEqual(sortAssets(['1.15.0-alpha.9', '1.14.3', '1.15.0-alpha.12', '1.14.10']
  .map(package_version => ({ package_version }))).map(a => a.package_version),
  ['1.14.10', '1.14.3', '1.15.0-alpha.12', '1.15.0-alpha.9']);
String.prototype.format = function(...args) { let i = 0; return this.replace(/%s/g, () => args[i++]); };
const id = 'a'.repeat(32);
const running = { operation_id: id, operation_state: 'running', operation_stage: 'restarting' };
const success = { operation_id: id, operation_state: 'succeeded', result_code: 0, upgraded: true, package_version: '1.14.0-r2' };

function harness(sequence) {
  const messages = [], calls = [], statuses = [], stored = new Map();
  let now = 0;
  let controller;
  const view = Function('rpc', 'view', 'ui', 'sbpUI', 'L', '_', 'window', 'setTimeout', 'Date', source)(
    { declare: ({ method }) => async (...args) => {
      calls.push([method, ...args]);
      assert.equal(method, 'core_operation_status');
      assert.ok(sequence.length, 'unexpected extra poll');
      const next = sequence.shift();
      if (next instanceof Error) throw next;
      if (typeof next === 'function') return next(controller);
      return next;
    } },
    { extend: (value) => value },
    {},
    { loadStyles() {} },
    { resolveDefault: (promise, fallback) => promise.catch(() => fallback) },
    (s) => s, {
      crypto: webcrypto,
      sessionStorage: {
        getItem: (key) => stored.get(key) ?? null,
        setItem: (key, value) => stored.set(key, value),
        removeItem: (key) => stored.delete(key)
      }
    },
    (fn, delay) => { now += delay; fn(); }, { now: () => now });
  controller = view;
  view.monitorToken = 0;
  view.operationBusy = true;
  view.canWrite = true;
  view.operationSection = { focus() {} };
  view.renderOperation = (status, message) => {
    view.operation = status;
    if (message) messages.push(message);
    statuses.push(status);
  };
  view.readInstalledStatus = async () => ({ code: 0, busy: false });
  return { view, messages, calls, statuses, stored };
}

// A brief connection interruption preserves the running job and its original ID.
{
  const h = harness([running, new Error('timeout'), new Error('network'), success]);
  await h.view.monitorOperation(id);
  assert.equal(h.view.operation, success);
  assert.equal(h.view.operationBusy, false);
  assert.equal(h.calls.length, 4);
  assert.ok(h.messages.some((message) => message.includes('Connection interrupted')));
}

// A terminal failure is reported as returned by the backend.
{
  const failure = { ...running, operation_state: 'failed', result_code: 1, error_code: 'upgrade_failed' };
  const h = harness([failure]);
  await h.view.monitorOperation(id);
  assert.equal(h.view.operation, failure);
  assert.equal(h.view.operationBusy, false);
}

// Missing or mismatched results and incomplete success records require confirmation.
for (const result of [{}, { ...success, operation_id: 'b'.repeat(32) },
  { ...success, operation_state: 'unknown' }, { ...success, result_code: 1 }]) {
  const h = harness([result]);
  h.view.operation = running;
  await h.view.monitorOperation(id);
  assert.deepEqual(h.view.operation, { ...running, operation_state: 'unknown' });
  assert.equal(h.view.operationBusy, true);
}

// A second click while the acceptance response is in flight submits no new job.
// A lost response polls only the original ID and clears the pending record at completion.
{
  let submissions = 0, submittedId, rejectSubmission;
  const h = harness([() => ({ ...success, operation_id: submittedId })]);
  h.view.operationBusy = false;
  const submit = (target, jobId) => {
    submissions++;
    assert.equal(target, 'sing-box-1.14.0-r2.apk');
    assert.match(jobId, /^[a-f0-9]{32}$/);
    submittedId = jobId;
    return new Promise((_resolve, reject) => { rejectSubmission = reject; });
  };
  const operation = h.view.runOperation(submit, 'sing-box-1.14.0-r2.apk');
  await h.view.runOperation(submit, 'sing-box-1.14.0-r2.apk');
  assert.equal(submissions, 1);
  assert.equal(JSON.parse([...h.stored.values()][0]).operation_id, submittedId);
  rejectSubmission(new Error('reply lost'));
  await operation;
  assert.equal(h.calls[0][1], submittedId);
  assert.equal(h.view.operation.operation_state, 'succeeded');
  assert.equal(h.stored.size, 0);
}

// Explicit submission rejection clears the pending record and leaves the action retryable.
{
  const h = harness([]);
  h.view.operationBusy = false;
  await h.view.runOperation(async () => ({ code: 1, error_code: 'insufficient_storage' }), 'sing-box-1.14.0-r2.apk');
  assert.equal(h.stored.size, 0);
  assert.equal(h.view.operationBusy, false);
  assert.equal(h.view.operation.rejected, true);
  assert.equal(h.view.operation.error_code, 'insufficient_storage');
}

// A late response from an abandoned monitor cannot overwrite the current view.
{
  const h = harness([(view) => { view.monitorToken++; return success; }]);
  await h.view.monitorOperation(id);
  assert.equal(h.statuses.length, 0);
}

// Prolonged disconnection has a bounded foreground wait and preserves uncertainty.
{
  const h = harness(Array.from({ length: 900 }, () => new Error('offline')));
  h.view.operation = running;
  await h.view.monitorOperation(id);
  assert.equal(h.view.operation.operation_state, 'unknown');
  assert.equal(h.calls.length, 900);
}
console.log('Core operation UI reconnect, job identity, duplicate submission and terminal-result tests passed');

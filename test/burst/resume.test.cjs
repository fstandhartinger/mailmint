'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load, log } = require('./load.cjs');
function fixture(rows = [], options = {}) {
  const calls = [], processed = [], events = [], remaining = [...rows];
  const query = async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes('SELECT * FROM messages')) return { rows: remaining.length ? [remaining.shift()] : [] };
    if (sql.includes('SELECT count(*)')) {
      if (options.reportFails) throw Error('report outage');
      return { rows: [{ n: 0 }] };
    }
    return { rows: [], rowCount: 1 };
  };
  const resume = load('packages/api/src/resume.js', {
    './db': { query, tx: (fn) => fn({ query }) }, './log': { log },
    './pipeline': { processMessage: async (message, opts) => { processed.push({ message, opts }); return {}; } },
    './messages': { emitEvent: async (...args) => { events.push(args); if (options.eventFails) throw Error('event outage'); } },
  });
  return { resume, calls, processed, events };
}
const message = (attempts = 0, id = 'm') => ({ id, account_id: 7, mailbox_id: 'b', parse_attempts: attempts, received_at: '2026-01-01T00:00:00Z' });
test('resume empty queue returns zero without processing anything', async () => {
  const f = fixture(); assert.equal(await f.resume.sweep(), 0); assert.equal(f.processed.length, 0);
});
for (const attempts of [undefined, null, 0, 1, '2']) {
  test(`resume claiming stored attempts ${String(attempts)} increments atomically`, async () => {
    const f = fixture([message(attempts)]); const out = await f.resume.claim(); assert.equal(out.parse_attempts, Number(attempts || 0) + 1);
    assert.match(f.calls[0].sql, /FOR UPDATE SKIP LOCKED/); assert.deepEqual(f.calls[1].params, ['m', out.parse_attempts]);
    assert.deepEqual(f.calls[0].params, [String(f.resume.RESUME_AFTER_MS), String(f.resume.RESUME_MAX_AGE_MS)]);
  });
}
for (const attempts of [0, 1, 2]) {
  test(`resume allowed retry ${attempts + 1} never bills again`, async () => {
    const f = fixture([message(attempts)]); assert.equal(await f.resume.sweep(), 1); assert.equal(f.processed.length, 1); assert.deepEqual(f.processed[0].opts, { bill: false }); assert.equal(f.events.length, 0);
  });
}
test('resume exhausted message is abandoned and emits one failure event', async () => {
  const f = fixture([message(3)]); assert.equal(await f.resume.sweep(), 0); assert.equal(f.processed.length, 0);
  const write = f.calls.find((c) => c.sql.includes("SET status = 'failed'")); assert.ok(write); assert.match(write.sql, /status = 'received'/); assert.equal(JSON.parse(write.params[1]).code, 'parse_abandoned'); assert.equal(f.events[0][1].type, 'message.failed');
});
test('resume failed event telemetry does not re-drive an exhausted message', async () => {
  const f = fixture([message(3)], { eventFails: true }); assert.equal(await f.resume.sweep(), 0); assert.equal(f.processed.length, 0);
});
test('resume batch bound limits one sweep to five messages', async () => {
  const f = fixture(Array.from({ length: 10 }, (_, i) => message(0, `m${i}`)));
  assert.equal(await f.resume.sweep(), 5); assert.equal(f.processed.length, 5);
});
test('resume abandonment leaves capacity for subsequent valid messages', async () => {
  const f = fixture([message(3, 'exhausted'), message(0, 'valid')]); assert.equal(await f.resume.sweep(), 1); assert.equal(f.processed[0].message.id, 'valid');
});
test('resume old-message reporting tolerates a DB outage', async () => {
  const f = fixture([], { reportFails: true }); await f.resume.reportTooOld(); assert.equal(f.calls.length, 1);
});

'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load, log } = require('./load.cjs');
const originalParser = require('../../packages/api/src/parser');
function parserFixture(fn) { return load('packages/api/src/parser.js', { './log': { log }, 'mailmint-parser': fn }); }
for (const value of [null, undefined, false, 1, 'text']) {
  test(`parser wrapper rejects unusable result ${String(value)}`, async () => {
    await assert.rejects(parserFixture({ parseMessage: async () => value }).parseMessage('synthetic'), /parser returned nothing/);
  });
}
for (const shape of [{}, { default: {} }, { parseMessage: 4 }]) {
  test(`parser availability reports malformed exports ${JSON.stringify(shape)}`, () => assert.equal(parserFixture(shape).parserAvailable(), false));
}
test('parser default export is accepted and receives original options', async () => {
  let received;
  const p = parserFixture({ default: { parseMessage: async (...args) => { received = args; return {}; } } });
  const opts = { schema: [{ name: 'x' }], llm: false };
  const out = await p.parseMessage(Buffer.from('x'), opts);
  assert.equal(received[1], opts); assert.equal(out.parse.llm_used, false); assert.deepEqual(out.flags, []); assert.deepEqual(out.fields, {}); assert.deepEqual(out.tables, []);
  assert.equal(typeof out.parse.timings_ms.total, 'number'); assert.deepEqual(out.parse.warnings, []);
});
test('parser wrapper normalizes malformed optional collection values', async () => {
  const out = await parserFixture({ parseMessage: async () => ({ attachments: 1, tables: {}, flags: 'bad', fields: 'bad', parse: { model: 'synthetic-model' } }) }).parseMessage('x');
  assert.deepEqual(out.attachments, []); assert.deepEqual(out.tables, []); assert.deepEqual(out.flags, []); assert.deepEqual(out.fields, {}); assert.equal(out.parse.llm_used, true);
});
test('parser wrapper preserves explicit zero timing and llm flag', async () => {
  const out = await parserFixture({ parseMessage: async () => ({ parse: { model: 'synthetic', llm_used: false, timings_ms: { total: 0 }, warnings: ['reason'] } }) }).parseMessage('x');
  assert.equal(out.parse.timings_ms.total, 0); assert.equal(out.parse.llm_used, false); assert.deepEqual(out.parse.warnings, ['reason']);
});
for (const flag of ['low_confidence:x', 'missing_required:x', 'type_error:x', 'hallucinated_evidence:x', 'enum_violation:x', 'rule_llm_disagreement:x', 'arithmetic_mismatch', 'table_truncated', 'attachment_unreadable']) {
  test(`review detection recognizes ${flag}`, () => assert.equal(originalParser.needsReview([flag]), true));
}
for (const flag of ['quota_exceeded', 'no_schema', 'low_confidence', 'other:x', '', null]) {
  test(`review detection ignores informational flag ${String(flag)}`, () => assert.equal(originalParser.needsReview([flag]), false));
}
test('mean confidence ignores absent/non-numeric values and rounds consistently', () => {
  assert.equal(originalParser.meanConfidence({ a: { confidence: 1 / 3 }, b: { confidence: 2 / 3 }, c: null, d: { confidence: '1' } }), 0.5);
  assert.equal(originalParser.meanConfidence({}), null);
});
function pipelineFixture({ paused = false, parseFails = false, eventFails = false, enqueueFails = false } = {}) {
  const events = [], queued = [], parses = [];
  const message = { id: 'm', mailbox_id: 'b', account_id: 7 };
  const pipeline = load('packages/api/src/pipeline.js', {
    './db': { query: async () => ({ rows: [] }) }, './log': { log },
    './messages': {
      parseStored: async (m, opts) => { parses.push({ m, opts }); if (parseFails) throw Error('parse failed'); return { message: m, mailbox: { paused } }; },
      emitEvent: async (_, data) => { events.push(data); if (eventFails) throw Error('event failed'); },
    },
    './webhooks': { enqueueForMailbox: async (data) => { queued.push(data); if (enqueueFails) throw Error('enqueue failed'); } },
  });
  return { pipeline, message, events, queued, parses };
}
for (const [label, fixtureOpts, processOpts, expected] of [['normal', {}, {}, 1], ['paused', { paused: true }, {}, 0], ['delivery suppressed', {}, { deliver: false }, 0]]) {
  test(`pipeline ${label} emits parse event and controls fanout`, async () => {
    const f = pipelineFixture(fixtureOpts); const out = await f.pipeline.processMessage(f.message, processOpts);
    assert.equal(out.message.id, 'm'); assert.equal(f.queued.length, expected); assert.equal(f.events[0].type, 'message.parsed'); assert.equal(f.parses[0].opts, processOpts);
  });
}
for (const stage of ['parseFails', 'eventFails', 'enqueueFails']) {
  test(`pipeline ${stage} records failure without rejecting caller`, async () => {
    const f = pipelineFixture({ [stage]: true }); const out = await f.pipeline.processMessage(f.message);
    assert.ok(out.error instanceof Error); assert.equal(f.events.at(-1).type, 'message.failed');
  });
}
test('pipeline custom event type is used for replay', async () => {
  const f = pipelineFixture(); await f.pipeline.processMessage(f.message, { eventType: 'message.reparsed', bill: false });
  assert.equal(f.events[0].type, 'message.reparsed'); assert.equal(f.parses[0].opts.bill, false);
});
test('pipeline scoped message lookup sends account id as a parameter', async () => {
  const calls = [];
  const p = load('packages/api/src/pipeline.js', { './db': { query: async (...args) => { calls.push(args); return { rows: [] }; } }, './log': { log }, './messages': {}, './webhooks': {} });
  assert.equal(await p.loadMessage('m', 4), null); await p.loadMessage('m');
  assert.deepEqual(calls[0][1], ['m', 4]); assert.match(calls[0][0], /account_id = \$2/); assert.deepEqual(calls[1][1], ['m']);
});

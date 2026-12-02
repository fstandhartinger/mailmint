'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load, log, errors } = require('./load.cjs');
const parserLogic = require('../../packages/api/src/parser');
const schemaLogic = require('../../packages/api/src/schema');
function fixture(options = {}) {
  const routes = new Map(), calls = { db: [], quota: [], parse: [], verify: [], pipeline: [] };
  const router = {};
  for (const verb of ['get', 'post', 'patch', 'delete']) router[verb] = (url, ...handlers) => routes.set(`${verb} ${url}`, handlers.flat(Infinity));
  const account = { id: 8, key_mode: options.testMode ? 'test' : 'live' };
  const mailbox = { id: 'b', token: '0123456789ab', account_id: 8 };
  load('packages/api/src/api.js', {
    express: { Router: () => router }, './db': { query: async (...args) => { calls.db.push(args); return { rows: options.rows || [] }; } },
    './config': { config: { maxRawBytes: 64, inboundDomain: 'mail.invalid', publicUrl: '', origin: 'test' }, PLANS: {} },
    './log': { log }, './ids': { ulid: () => 'synthetic-id' }, './errors': errors,
    './auth': {
      authenticate: async () => { if (options.authError) throw options.authError; return account; },
      requireQuota: async (...args) => { calls.quota.push(args); if (options.quotaError) throw options.quotaError; },
    },
    './sender-auth': { verifyRaw: async (...args) => { calls.verify.push(args); return { dkim: options.dkim || 'pass' }; } },
    './schema': schemaLogic, './mailboxes': { get: async () => mailbox }, './reparse': {}, './webhook-endpoints': {},
    './messages': {
      renderSummary: (row) => ({ id: row.id, view: 'summary' }), renderReviewRow: (row) => ({ id: row.id, view: 'review' }),
      renderResult: (row, box, opts) => ({ id: row.id, box, opts }),
      ingest: async () => ({ id: 'm', duplicate: !!options.duplicate }),
    },
    './pipeline': {
      loadMessage: async () => options.existing || null,
      processMessage: async (message, opts) => { calls.pipeline.push({ message, opts }); return options.pipelineError ? { error: options.pipelineError } : { message, mailbox }; },
    },
    './parser': { ...parserLogic, parseMessage: async (input, opts) => {
      calls.parse.push({ input, opts }); if (options.parseError) throw options.parseError;
      return { flags: [], fields: {}, attachments: options.attachments || [], parse: { llm_used: false, timings_ms: {} } };
    } },
    './ratelimit': { rateLimit: (_, __, next) => next() },
  });
  async function request(verb, url, { body, query = {}, params = {} } = {}) {
    const req = { body, query, params, id: 'req_synthetic', protocol: 'https', ip: '127.0.0.1', get: (name) => name === 'host' ? 'api.invalid' : undefined };
    const res = { statusCode: 200, status(n) { this.statusCode = n; return this; }, json(value) { this.body = value; return this; } };
    const handlers = routes.get(`${verb} ${url}`); assert.ok(handlers, `registered route ${verb} ${url}`);
    for (const handler of handlers) {
      let advanced = false, error;
      await handler(req, res, (e) => { advanced = true; error = e; });
      if (error) throw error;
      if (!advanced) break;
    }
    return res;
  }
  return { request, calls, account };
}
const bad = (code, status = 400) => (e) => e.code === code && e.status === status;
for (const [label, body] of [['absent', undefined], ['empty', {}], ['empty raw', { raw_mime: '' }], ['numeric raw', { raw_mime: 123 }], ['null raw', { raw_mime: null }]]) {
  test(`/parse ${label} input rejected before quota or provider work`, async () => {
    const f = fixture(); await assert.rejects(f.request('post', '/parse', { body }), bad('missing_input'));
    assert.equal(f.calls.quota.length, 0); assert.equal(f.calls.parse.length, 0); assert.equal(f.calls.db.length, 0);
  });
}
for (const property of ['subject', 'text', 'html']) {
  test(`/parse accepts Unicode ${property} and passes schema to parser`, async () => {
    const f = fixture(); const res = await f.request('post', '/parse', { body: { [property]: '東京 € 😀', schema: { total: 'number' } } });
    assert.equal(res.statusCode, 200); assert.equal(f.calls.parse[0].input[property], '東京 € 😀'); assert.equal(f.calls.parse[0].opts.schema[0].type, 'number');
    assert.equal(f.calls.verify.length, 0); assert.equal(res.body.id, null); assert.equal(res.body.raw_url, null);
  });
}
for (const schema of ['bad', [{ name: '2bad' }], [{ name: 'total', type: 'bogus' }]]) {
  test(`/parse invalid schema ${JSON.stringify(schema)} rejected before billing`, async () => {
    const f = fixture(); await assert.rejects(f.request('post', '/parse', { body: { text: 'a', schema } }), bad('invalid_schema')); assert.equal(f.calls.quota.length, 0);
  });
}
for (const encoding of ['raw', 'base64']) {
  test(`/parse ${encoding} RFC822 input is decoded before parser and auth checks`, async () => {
    const f = fixture(); const text = 'From: a@example.invalid\r\n\r\n文';
    await f.request('post', '/parse', { body: { raw_mime: encoding === 'raw' ? text : Buffer.from(text).toString('base64') } });
    assert.equal(f.calls.parse[0].input.toString(), text); assert.equal(f.calls.verify[0][0].toString(), text); assert.equal(f.calls.quota.length, 1);
  });
}
for (const length of [64, 65]) {
  test(`/parse raw message size boundary ${length}`, async () => {
    const f = fixture(); const promise = f.request('post', '/parse', { body: { raw_mime: Buffer.alloc(length, 65).toString('base64') } });
    if (length === 65) { await assert.rejects(promise, bad('too_large')); assert.equal(f.calls.quota.length, 0); }
    else { await promise; assert.equal(f.calls.parse[0].input.length, 64); }
  });
}
test('/parse authentication error stops downstream handlers', async () => {
  const f = fixture({ authError: new errors.ApiError(401, 'invalid_api_key', 'synthetic') });
  await assert.rejects(f.request('post', '/parse', { body: { text: 'x' } }), bad('invalid_api_key', 401)); assert.equal(f.calls.quota.length, 0); assert.equal(f.calls.parse.length, 0);
});
test('/parse quota error stops provider and usage writes', async () => {
  const f = fixture({ quotaError: new errors.ApiError(402, 'quota_exceeded', 'synthetic') });
  await assert.rejects(f.request('post', '/parse', { body: { text: 'x' } }), bad('quota_exceeded', 402)); assert.equal(f.calls.parse.length, 0); assert.equal(f.calls.db.length, 0);
});
test('/parse provider failure becomes a 502 without a success usage event', async () => {
  const f = fixture({ parseError: Error('injected parser outage') });
  await assert.rejects(f.request('post', '/parse', { body: { text: 'x' } }), bad('parse_failed', 502)); assert.equal(f.calls.db.length, 0);
});
for (const testMode of [false, true]) {
  test(`/parse usage event billable=${!testMode}`, async () => {
    const f = fixture({ testMode }); await f.request('post', '/parse', { body: { text: 'x' } });
    assert.equal(f.calls.db[0][1][1], !testMode); assert.match(f.calls.db[0][0], /INSERT INTO usage_events/);
  });
}
test('/parse strips transient attachment bytes from the response', async () => {
  const f = fixture({ attachments: [{ id: 'att_1', bytes: Buffer.from('synthetic'), filename: 'a.txt' }] });
  const res = await f.request('post', '/parse', { body: { text: 'x' } });
  assert.equal(res.body.attachments[0].bytes, undefined); assert.equal(res.body.attachments[0].url, null); assert.equal(res.body.attachments[0].filename, 'a.txt');
});
test('/parse body-altered DKIM verdict adds a visible flag', async () => {
  const f = fixture({ dkim: 'body_altered' }); const res = await f.request('post', '/parse', { body: { raw_mime: 'Subject: x\n\nx' } });
  assert.equal(res.body.auth.dkim, 'body_altered'); assert.ok(res.body.flags.includes('dkim_body_altered'));
});
for (const [value, expected] of [[undefined, 25], ['', 25], ['0', 25], ['-1', 25], ['NaN', 25], ['Infinity', 25], ['2.9', 2], ['999', 200], ['1', 1]]) {
  test(`/messages page limit ${String(value)} maps to ${expected}`, async () => {
    const f = fixture(); await f.request('get', '/messages', { query: { limit: value } }); assert.equal(f.calls.db[0][1].at(-1), expected + 1);
  });
}
for (const property of ['since', 'until']) {
  test(`/messages invalid ${property} never reaches DB`, async () => {
    const f = fixture(); await assert.rejects(f.request('get', '/messages', { query: { [property]: 'not-a-date' } }), bad(`invalid_${property}`)); assert.equal(f.calls.db.length, 0);
  });
}
for (const property of ['from', 'subject', 'to', 'tag']) {
  test(`/messages long ${property} rejected at 201 characters`, async () => {
    const f = fixture(); await assert.rejects(f.request('get', '/messages', { query: { [property]: 'x'.repeat(201) } }), bad('query_too_long')); assert.equal(f.calls.db.length, 0);
  });
}
for (const property of ['from', 'subject', 'to']) {
  test(`/messages ${property} wildcard input remains a literal SQL parameter`, async () => {
    const f = fixture(); await f.request('get', '/messages', { query: { [property]: "文%_\\'" } });
    assert.equal(f.calls.db[0][1][1], "%文\\%\\_\\\\'%"); assert.ok(!f.calls.db[0][0].includes('文')); assert.equal(f.calls.db[0][1][0], 8);
  });
}
test('/messages lookahead determines cursor and the requested review view', async () => {
  const f = fixture({ rows: [{ id: 'newest' }, { id: 'middle' }, { id: 'oldest' }] });
  const res = await f.request('get', '/messages', { query: { limit: '2', view: 'review' } });
  assert.deepEqual(res.body.data, [{ id: 'newest', view: 'review' }, { id: 'middle', view: 'review' }]); assert.equal(res.body.next_cursor, 'middle');
});
for (const cursor of ['-1', 'NaN', 'Infinity', 'not-an-id']) {
  test(`/events invalid cursor ${cursor} rejected without DB IO`, async () => {
    const f = fixture(); await assert.rejects(f.request('get', '/events', { query: { cursor } }), bad('invalid_cursor')); assert.equal(f.calls.db.length, 0);
  });
}
test('/events empty page preserves cursor and indicates completion', async () => {
  const f = fixture(); const res = await f.request('get', '/events', { query: { cursor: '42', mailbox_id: 'b' } });
  assert.deepEqual(res.body, { events: [], next_cursor: '42', has_more: false }); assert.deepEqual(f.calls.db[0][1], [8, 42, 'b', 50]);
});
test('/test/deliver duplicate returns the stored message without processing again', async () => {
  const f = fixture({ duplicate: true, existing: { id: 'm' } });
  const res = await f.request('post', '/test/deliver', { body: { mailbox_id: 'b', raw_mime: 'Subject: x\n\nx' } });
  assert.equal(res.statusCode, 200); assert.equal(f.calls.pipeline.length, 0);
});
for (const testMode of [false, true]) {
  test(`/test/deliver key mode ${testMode ? 'test' : 'live'} controls billing`, async () => {
    const f = fixture({ testMode }); const res = await f.request('post', '/test/deliver', { body: { mailbox_id: 'b', raw_mime: 'Subject: x\n\nx', deliver: false } });
    assert.equal(res.statusCode, 201); assert.equal(f.calls.pipeline[0].opts.bill, !testMode); assert.equal(f.calls.pipeline[0].opts.deliver, false);
  });
}
test('/test/deliver parse failure reports the stored message id', async () => {
  const f = fixture({ pipelineError: Error('parse failure') });
  await assert.rejects(f.request('post', '/test/deliver', { body: { mailbox_id: 'b', raw_mime: 'Subject: x\n\nx' } }), (e) => e.status === 502 && e.details.message_id === 'm');
});
test('/parse parts obey the same byte cap as raw MIME', { skip: process.env.MAILMINT_RUN_KNOWN_BUGS === '1' ? false : 'BUG-005: text/html/subject path has no maxRawBytes check; see BUGS.md' }, async () => {
  const f = fixture(); await assert.rejects(f.request('post', '/parse', { body: { text: 'x'.repeat(65) } }), bad('too_large'));
});

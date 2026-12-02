'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load, log, errors } = require('./load.cjs');
const parser = require('../../packages/api/src/parser');
const ids = require('../../packages/api/src/ids');
const addresses = require('../../packages/api/src/addresses');
const schema = require('../../packages/api/src/schema');
function renderFixture() {
  return load('packages/api/src/messages.js', {
    './db': {}, './config': { config: { inboundDomain: 'mail.invalid', extractedTextPreview: 5, publicUrl: '' } },
    './log': { log }, './ids': ids, './parser': parser, './auth': {}, './addresses': addresses, './errors': errors,
  });
}
const row = () => ({ id: 'm', mailbox_id: 'b', received_at: '2026-01-01T00:00:00Z', result: { attachments: [{ id: 'a', extracted: { kind: 'text', text: 'abcdefghij', pages: null, tables: [] } }] }, status: 'parsed', needs_review: false, raw_ref: 'raw', flags: [] });
const mailbox = { id: 'b', token: '0123456789ab', name: 'Inbox' };
for (const base of ['', 'https://api.invalid', 'https://api.invalid/']) {
  test(`message rendering builds links for base ${JSON.stringify(base)}`, () => {
    const out = renderFixture().renderResult(row(), mailbox, { base }); const root = base.replace(/\/$/, '');
    assert.equal(out.raw_url, `${root}/v1/messages/m/raw`); assert.equal(out.attachments[0].url, `${root}/v1/attachments/a`); assert.equal(out.mailbox.address, '0123456789ab@mail.invalid');
  });
}
for (const [label, opts, expected] of [['preview', {}, 'abcde'], ['full extracted text', { include: new Set(['extracted_text']) }, 'abcdefghij'], ['exclude extracted', { exclude: new Set(['extracted']) }, undefined]]) {
  test(`message rendering ${label} option`, () => {
    const source = row(); const before = structuredClone(source); const out = renderFixture().renderResult(source, mailbox, opts);
    assert.equal(out.attachments[0].extracted?.text, expected); assert.deepEqual(source, before);
    if (label === 'preview') { assert.equal(out.attachments[0].extracted.text_length, 10); assert.equal(out.attachments[0].extracted.text_truncated, true); }
  });
}
test('message inline attachment option uses only the explicitly supplied bytes', () => {
  const r = renderFixture();
  assert.equal(r.renderResult(row(), mailbox).attachments[0].content_base64, undefined);
  assert.equal(r.renderResult(row(), mailbox, { include: new Set(['attachments']), attachmentBytes: { a: Buffer.from('文') } }).attachments[0].content_base64, Buffer.from('文').toString('base64'));
});
test('message at exact preview length is returned without a truncation flag', () => {
  const source = row(); source.result.attachments[0].extracted.text = 'abcde';
  const out = renderFixture().renderResult(source, mailbox); assert.equal(out.attachments[0].extracted.text_truncated, undefined);
});
test('message authoritative edge verdict wins and retains parser-only auth keys', () => {
  const source = row(); source.result.auth = { dkim: 'pass', custom: 'retained' }; source.envelope = { auth: { dkim: 'fail' }, auth_details: { reason: 'synthetic' } }; source.spam_score = 5;
  const out = renderFixture().renderResult(source, null); assert.equal(out.auth.dkim, 'fail'); assert.equal(out.auth.custom, 'retained'); assert.equal(out.auth.spam_score, 5); assert.deepEqual(out.auth_details, { reason: 'synthetic' });
});
for (const to of [undefined, null, '', 'a@example.invalid', ['a@example.invalid', 'b@example.invalid'], 42]) {
  test(`message summary recipients ${JSON.stringify(to)} normalize to an array`, () => {
    const source = row(); source.envelope = { to };
    const out = renderFixture().renderSummary(source); assert.deepEqual(out.to, Array.isArray(to) ? to : typeof to === 'string' ? [to] : []);
    assert.equal(out.attachments[0].extracted.text_length, 10); assert.equal(out.attachments[0].extracted.text, undefined);
  });
}
test('review rows attach field evidence only to review-worthy flags', () => {
  const source = row(); source.flags = ['quota_exceeded', 'low_confidence:total', 'arithmetic_mismatch']; source.result.fields = { total: { value: 31, confidence: 0.3, source: 'rule', evidence: 'Total 31' } };
  const out = renderFixture().renderReviewRow(source); assert.equal(out.issues.length, 2); assert.equal(out.issues[0].field, 'total'); assert.equal(out.issues[0].value, 31); assert.equal(out.issues[1].field, null);
});
function mailboxFixture(query = async () => ({ rows: [] })) {
  return load('packages/api/src/mailboxes.js', { './db': { query }, './config': { config: { inboundDomain: 'mail.invalid' } }, './log': { log }, './ids': ids, './schema': schema, './addresses': addresses, './errors': errors });
}
for (const url of [undefined, null, '']) {
  test(`webhook URL ${String(url)} clears the alias`, () => assert.equal(mailboxFixture().assertWebhookUrl(url), null));
}
for (const url of ['relative/path', '//example.invalid/hook', 'ftp://example.invalid', 'file:///tmp/x', 'mailto:a@example.invalid', 'javascript:void(0)', {}, false]) {
  test(`webhook URL invalid transport ${JSON.stringify(url)}`, () => assert.throws(() => mailboxFixture().assertWebhookUrl(url), (e) => e.code === 'invalid_webhook_url' && e.status === 400));
}
for (const url of ['https://example.invalid/hook?q=文', 'http://example.invalid', 'HTTPS://EXAMPLE.INVALID/hook']) {
  test(`webhook URL normalizes ${url}`, () => assert.equal(mailboxFixture().assertWebhookUrl(url), new URL(url).toString()));
}
for (const includeSecret of [false, true]) {
  test(`public mailbox endpoint secrets includeSecret=${includeSecret}`, () => {
    const mb = { ...mailbox, created_at: '2026-01-01', endpoints: [{ id: 'e', url: 'https://receiver.invalid', secret: 'synthetic', last_delivered_at: null }] };
    const out = mailboxFixture().publicMailbox(mb, { includeSecret });
    assert.equal(Object.hasOwn(out, 'webhook_secret'), includeSecret); assert.equal(Object.hasOwn(out.webhooks[0], 'secret'), includeSecret); assert.equal(out.webhook_url, 'https://receiver.invalid');
  });
}
test('public mailbox with no endpoints renders null aliases', () => {
  const out = mailboxFixture().publicMailbox({ ...mailbox, created_at: '2026-01-01' }, { includeSecret: true });
  assert.equal(out.webhook_url, null); assert.equal(out.webhook_secret, null); assert.deepEqual(out.webhooks, []);
});
test('mailbox creation refuses the account cap before any transaction', async () => {
  const m = mailboxFixture(async () => ({ rows: [{ n: 100000 }] })); await assert.rejects(m.create(7), (e) => e.status === 409 && e.code === 'too_many_mailboxes');
});
test('mailbox lookup is scoped to account and ignores deleted records', async () => {
  let captured;
  const m = mailboxFixture(async (...args) => { captured = args; return { rows: [] }; });
  await assert.rejects(m.get(7, 'b'), (e) => e.status === 404); assert.deepEqual(captured[1], ['b', 7]); assert.match(captured[0], /deleted_at IS NULL/);
});
function rateFixture(t) {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const saved = [process.env.RATE_LIMIT_BURST, process.env.RATE_LIMIT_PER_MINUTE];
  process.env.RATE_LIMIT_BURST = '3'; process.env.RATE_LIMIT_PER_MINUTE = '60';
  let rate;
  try { rate = load('packages/api/src/ratelimit.js', { './errors': errors }); }
  finally {
    for (const [i, name] of ['RATE_LIMIT_BURST', 'RATE_LIMIT_PER_MINUTE'].entries()) {
      if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i];
    }
  }
  return { rate, advance: (ms) => { now += ms; } };
}
test('rate bucket permits exactly the configured burst then asks for a retry', (t) => {
  const { rate } = rateFixture(t); assert.deepEqual([rate.take('a').remaining, rate.take('a').remaining, rate.take('a').remaining], [2, 1, 0]);
  assert.deepEqual(rate.take('a'), { ok: false, remaining: 0, retryAfterSeconds: 1 });
});
test('rate buckets isolate accounts and refill only whole usable tokens', (t) => {
  const { rate, advance } = rateFixture(t); for (let i = 0; i < 3; i++) rate.take('a');
  assert.equal(rate.take('b').remaining, 2); advance(999); assert.equal(rate.take('a').ok, false); advance(1); assert.equal(rate.take('a').ok, true); assert.equal(rate.take('a').ok, false);
});
test('rate refill caps accumulated credit at burst capacity', (t) => {
  const { rate, advance } = rateFixture(t); rate.take('a'); advance(3600000); assert.equal(rate.take('a').remaining, 2);
});
test('rate middleware bypasses unauthenticated requests', (t) => {
  const { rate } = rateFixture(t); let called = 0; rate.rateLimit({}, { set() { assert.fail('must not set headers'); } }, () => called++); assert.equal(called, 1);
});
test('rate middleware emits documented limit headers and a 429', (t) => {
  const { rate } = rateFixture(t); for (let i = 0; i < 3; i++) rate.take('7');
  const headers = {}; let error;
  rate.rateLimit({ account: { id: 7 } }, { set(name, value) { if (typeof name === 'object') Object.assign(headers, name); else headers[name] = value; } }, (e) => { error = e; });
  assert.equal(error.status, 429); assert.equal(error.code, 'rate_limited'); assert.equal(headers['Retry-After'], '1'); assert.equal(headers['X-RateLimit-Remaining'], '0'); assert.equal(headers['X-RateLimit-Burst'], '3');
});

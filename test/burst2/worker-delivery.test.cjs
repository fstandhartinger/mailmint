'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load, log } = require('./helpers.cjs');
const { HttpError } = require('../../packages/intake/src/http');
const { receivedHeader, rfc5322Date } = require('../../packages/smtpd/src/received');
const fs = require('node:fs');
const path = require('node:path');
const { SourceTextModule } = require('node:vm');
// Cloudflare consumes this ES module, while its parent npm package declares
// CommonJS. Evaluate the unchanged source as ESM, with its real coverage name.
const filename = path.resolve(__dirname, '../../packages/smtpd/src/worker/cloudflare-email-worker.js');
const worker = (async () => {
  const mod = new SourceTextModule(fs.readFileSync(filename, 'utf8'), { identifier: filename });
  await mod.link(() => { throw new Error('unexpected worker import'); });
  await mod.evaluate();
  return mod.namespace.default;
})();
const env = { MAILMINT_ENDPOINT: 'https://receiver.example.test/inbound/cloudflare', MAILMINT_SECRET: 'synthetic-only' };
function message() {
  const rejects = [], forwards = [];
  return { from: 'sender@example.test', to: 'box@example.test', rawSize: 123,
    raw: new ReadableStream({ start(c) { c.close(); } }), headers: new Headers({ 'message-id': '<synthetic@example.test>' }),
    canBeForwarded: true, rejects, forwards,
    setReject: (reason) => rejects.push(reason), forward: async (target) => { forwards.push(target); },
  };
}
test('email worker streams original body and exact envelope headers', async (t) => {
  const m = message(), calls = [];
  t.mock.method(globalThis, 'fetch', async (...args) => { calls.push(args); return { ok: true }; });
  await (await worker).email(m, env, {});
  assert.equal(calls.length, 1); assert.equal(calls[0][0], env.MAILMINT_ENDPOINT);
  assert.equal(calls[0][1].body, m.raw); assert.equal(calls[0][1].duplex, 'half');
  assert.deepEqual(calls[0][1].headers, { 'content-type': 'message/rfc822',
    'x-mailmint-secret': 'synthetic-only', 'x-mailmint-from': m.from, 'x-mailmint-to': m.to,
    'x-mailmint-size': '123', 'x-mailmint-worker': 'cloudflare-email-routing', 'x-mailmint-message-id': '<synthetic@example.test>' });
  assert.deepEqual(m.rejects, []);
});
for (const missing of ['MAILMINT_ENDPOINT', 'MAILMINT_SECRET']) test(`email worker requires ${missing}`, async () => {
  await assert.rejects((await worker).email(message(), { ...env, [missing]: '' }, {}), /is not set/);
});
for (const [status, prefix] of [[404, '550 5.1.1'], [410, '550 5.1.1'], [413, '552 5.3.4']]) {
  test(`email worker permanent recipient rejection ${status}`, async (t) => {
    const m = message(); t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status }));
    await (await worker).email(m, env, {});
    assert.equal(m.rejects.length, 1); assert.ok(m.rejects[0].startsWith(prefix));
  });
}
for (const status of [401, 403, 408, 429, 500, 503]) test(`email worker temporary error ${status}`, async (t) => {
  const m = message(); t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status }));
  await assert.rejects((await worker).email(m, env, {}), status === 401 || status === 403 ? /credentials/ : new RegExp(String(status)));
  assert.deepEqual(m.rejects, []);
});
test('email worker transport failure temp-fails', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('synthetic unavailable'); });
  await assert.rejects((await worker).email(message(), env, {}), /mailmint unreachable: synthetic unavailable/);
});
test('email worker optional forwarding is registered with waitUntil', async (t) => {
  const m = message(), waiting = [];
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true }));
  await (await worker).email(m, { ...env, MAILMINT_ALSO_FORWARD_TO: 'archive@example.test' }, { waitUntil: (p) => waiting.push(p) });
  assert.deepEqual(m.forwards, ['archive@example.test']); assert.equal(waiting.length, 1); await Promise.all(waiting);
});
test('email worker swallows optional forwarding failure', async (t) => {
  const m = message(), waiting = [];
  m.forward = async () => { throw new Error('synthetic archive unavailable'); };
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true }));
  await (await worker).email(m, { ...env, MAILMINT_ALSO_FORWARD_TO: 'archive@example.test' }, { waitUntil: (p) => waiting.push(p) });
  await Promise.all(waiting);
});
test('email worker respects forwarding eligibility', async (t) => {
  const m = message(); m.canBeForwarded = false;
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true }));
  await (await worker).email(m, { ...env, MAILMINT_ALSO_FORWARD_TO: 'archive@example.test' },
    { waitUntil: () => assert.fail('forwarding must not start') });
  assert.deepEqual(m.forwards, []);
});
for (const configured of [false, true]) test(`email worker health configured=${configured}`, async () => {
  const result = await (await worker).fetch({}, configured ? env : {});
  assert.equal(result.status, configured ? 200 : 503);
  assert.equal(result.headers.get('content-type'), 'application/json');
  assert.deepEqual(await result.json(), { worker: 'mailmint-email', configured });
});

const date = new Date('2026-01-02T03:04:05Z');
test('Received date uses UTC day, month and padded time', () => {
  assert.equal(rfc5322Date(date), 'Fri, 2 Jan 2026 03:04:05 +0000');
});
for (const [options, protocol] of [[{}, 'SMTP'], [{ esmtp: true }, 'ESMTP'],
  [{ esmtp: true, smtputf8: true }, 'UTF8SMTP'], [{ tls: true }, 'ESMTPS'], [{ tls: true, smtputf8: true }, 'UTF8SMTPS']]) {
  test(`Received protocol ${protocol}`, () => {
    const result = receivedHeader({ helo: 'sender.test', remoteIp: '192.0.2.1', hostname: 'receiver.test', id: 'synthetic', date, ...options });
    assert.match(result, new RegExp(`with ${protocol} id synthetic;\\r\\n`));
    assert.ok(result.endsWith('\tFri, 2 Jan 2026 03:04:05 +0000\r\n'));
  });
}
test('Received includes reverse DNS, TLS details and recipient', () => {
  const result = receivedHeader({ helo: 'sender.test', remoteIp: '192.0.2.1', reverseDns: 'rdns.test', hostname: 'receiver.test',
    id: 'synthetic', date, tls: true, tlsInfo: { protocol: 'TLSv1.3', cipher: 'synthetic-cipher' }, forAddress: 'box@example.test' });
  assert.match(result, /sender.test \(rdns.test \[192.0.2.1\]\)/);
  assert.match(result, /version=TLSv1.3 cipher=synthetic-cipher/); assert.match(result, /for <box@example.test>;/);
});

function deliverFixture({ response = { json: { status: 'parsed', message_id: 'msg_synthetic' } }, fail = null } = {}) {
  const calls = [], retries = [];
  const api = load('packages/intake/src/deliver.js', { './http': { HttpError, request: async (...args) => {
    calls.push(args); if (fail) throw fail; return response;
  } }, './backoff': {
    delayFor: () => 0,
    // Test delivery's hand-off contract; retry itself is tested in intake-http.
    retry: async (fn, options) => { retries.push(options); return fn(1); },
  } });
  return { ...api, calls, retries };
}
test('Deliverer requires API URL and synthetic shared secret', () => {
  const f = deliverFixture(); assert.throws(() => new f.Deliverer({ secret: 'synthetic' }), /apiUrl/);
  assert.throws(() => new f.Deliverer({ apiUrl: 'https://api.test' }), /secret/);
});
test('Deliverer ping sends internal header and timeout', async () => {
  const f = deliverFixture({ response: { json: { ok: true } } });
  const d = new f.Deliverer({ apiUrl: 'https://api.test/', secret: 'synthetic', timeoutMs: 42 });
  assert.deepEqual(await d.ping(), { ok: true });
  assert.deepEqual(f.calls, [['https://api.test/internal/ping', { headers: { 'x-mailmint-internal': 'synthetic' }, timeoutMs: 42 }]]);
});
test('Deliverer serializes binary MIME and inferred idempotency', async () => {
  const f = deliverFixture(); const d = new f.Deliverer({ apiUrl: 'https://api.test', secret: 'synthetic' });
  const raw = Buffer.from([0, 255, 13, 10]);
  const out = await d.deliver({ mailboxToken: 'box', raw, envelope: { to: ['box@example.test'] }, messageId: '<synthetic@test>' });
  const options = f.calls[0][1];
  assert.equal(options.json.raw_mime, raw.toString('base64')); assert.equal(options.json.encoding, 'base64');
  assert.equal(options.json.idempotency_key, 'box:<synthetic@test>'); assert.equal(options.json.source, 'imap');
  assert.equal(options.headers['x-mailmint-idempotency-key'], 'box:<synthetic@test>');
  assert.equal(out.status, 'parsed'); assert.equal(out.apiMessageId, 'msg_synthetic'); assert.equal(out.bytes, raw.length);
  assert.equal(Object.hasOwn(options.json, 'wait'), false);
});
test('Deliverer preserves explicit request metadata and wait mode', async () => {
  const f = deliverFixture(); const d = new f.Deliverer({ apiUrl: 'https://api.test', secret: 'synthetic', wait: true, attempts: 2 });
  await d.deliver({ mailboxToken: 'box', raw: 'Grüße', envelope: { source: 'mailtm' },
    idempotencyKey: 'explicit-synthetic', receivedAt: '2026-01-02T03:04:05Z', requestId: 'req_synthetic',
    connector: 'connector_synthetic', forwarding: { provider: 'synthetic' } });
  const options = f.calls[0][1];
  assert.equal(Buffer.from(options.json.raw_mime, 'base64').toString(), 'Grüße');
  assert.equal(options.json.source, 'mailtm'); assert.equal(options.json.wait, true);
  assert.equal(options.headers['x-request-id'], 'req_synthetic'); assert.equal(options.json.idempotency_key, 'explicit-synthetic');
  assert.deepEqual(options.json.forwarding_confirmation, { provider: 'synthetic' });
  assert.equal(f.retries[0].attempts, 2);
});
test('Deliverer accepts empty response defaults without inventing API id', async () => {
  const f = deliverFixture({ response: {} }); const d = new f.Deliverer({ apiUrl: 'https://api.test', secret: 'synthetic' });
  const out = await d.deliver({ mailboxToken: 'box', raw: 'a' });
  assert.equal(out.status, 'received'); assert.equal(out.apiMessageId, null);
  assert.equal(f.calls[0][1].json.idempotency_key, null);
  assert.equal(Object.hasOwn(f.calls[0][1].headers, 'x-mailmint-idempotency-key'), false);
});
test('Deliverer propagates permanent rejection and records neutral error metadata', async () => {
  const failure = new HttpError('synthetic missing mailbox', { status: 404, body: { error: 'unknown_mailbox' } });
  const f = deliverFixture({ fail: failure }), logs = [];
  const d = new f.Deliverer({ apiUrl: 'https://api.test', secret: 'synthetic', logger: { ...log, error: (...args) => logs.push(args) } });
  await assert.rejects(d.deliver({ mailboxToken: 'box', raw: 'a' }), (err) => err === failure);
  assert.equal(logs[0][0], 'connector.deliver.rejected'); assert.equal(logs[0][1].status, 404);
});

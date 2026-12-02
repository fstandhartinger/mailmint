'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { load, expectFailure } = require('./helpers.cjs');
const backoff = require('../../packages/intake/src/backoff');
const { HttpError } = require('../../packages/intake/src/http');

for (const [attempt, expected] of [[-1, 1000], [0, 1000], [1, 1000], [2, 2000], [9, 256000], [10, 300000], [1000, 300000]]) {
  test(`backoff deterministic attempt ${attempt}`, () => assert.equal(backoff.delayFor(attempt, { jitter: false }), expected));
}
test('backoff honors custom minimum and cap', () => {
  assert.equal(backoff.delayFor(3, { baseMs: 10, maxMs: 25, minMs: 30, jitter: false }), 30);
});
test('backoff jitter spans full exponential interval', (t) => {
  t.mock.method(Math, 'random', () => 0);
  assert.equal(backoff.delayFor(2), 0);
  Math.random.mock.mockImplementation(() => 0.75);
  assert.equal(backoff.delayFor(2), 1500);
});
test('retry returns successful result and attempt number', async () => {
  assert.deepEqual(await backoff.retry(async (attempt) => ({ attempt })), { attempt: 1 });
});
test('retry exhausts exactly configured attempts preserving last error', async () => {
  let calls = 0;
  const failures = [], retryEvents = [];
  await assert.rejects(backoff.retry(async () => {
    const err = new Error(`synthetic ${++calls}`); failures.push(err); throw err;
  }, { attempts: 3, baseMs: 0, onRetry: (...args) => retryEvents.push(args) }), (err) => err === failures[2]);
  assert.equal(calls, 3);
  assert.deepEqual(retryEvents.map(([err, attempt, ms]) => [err.message, attempt, ms]),
    [['synthetic 1', 1, 0], ['synthetic 2', 2, 0]]);
});
test('retry stops immediately for permanent errors', async () => {
  let calls = 0;
  const err = Object.assign(new Error('synthetic permanent'), { permanent: true });
  await assert.rejects(backoff.retry(async () => { calls++; throw err; }), (e) => e === err);
  assert.equal(calls, 1);
});
test('retry can recover after a transient failure', async () => {
  const calls = [];
  const result = await backoff.retry(async (attempt) => {
    calls.push(attempt);
    if (attempt === 1) throw new Error('transient');
    return 'recovered';
  }, { attempts: 2, baseMs: 0 });
  assert.equal(result, 'recovered');
  assert.deepEqual(calls, [1, 2]);
});
test('retry stops on abort during its retry delay', async () => {
  const ac = new AbortController(); let calls = 0;
  const err = new Error('synthetic transient');
  await assert.rejects(backoff.retry(async () => { calls++; throw err; }, {
    signal: ac.signal, onRetry: () => ac.abort(), baseMs: 10000,
  }), (e) => e === err);
  assert.equal(calls, 1);
});
test('sleep resolves for an already aborted signal', async () => {
  const ac = new AbortController(); ac.abort();
  await backoff.sleep(10000, ac.signal);
});
test('sleep responds to abort after it starts', async () => {
  const ac = new AbortController(); const done = backoff.sleep(10000, ac.signal);
  ac.abort(); await done;
});
test('sleep resolves on elapsed timer', async () => { await backoff.sleep(0); });

for (const [status, permanent] of [[0, false], [200, false], [400, true], [401, true], [404, true],
  [408, false], [429, false], [499, true], [500, false], [503, false]]) {
  test(`HttpError classification ${status}`, () => {
    const err = new HttpError('synthetic', { status });
    assert.equal(err.status, status);
    assert.equal(err.permanent, permanent);
    assert.equal(err.name, 'HttpError');
  });
}
test('HttpError explicit transient override wins over status', () => {
  const err = new HttpError('synthetic', { status: 404, permanent: false, code: 'gone', body: { error: 'gone' } });
  assert.equal(err.permanent, false); assert.equal(err.code, 'gone'); assert.deepEqual(err.body, { error: 'gone' });
});

// EventEmitter models Node transport events without opening a socket. The real
// request serialization, timer and response parsing code are executed unchanged.
function fixture({ status = 200, chunks = ['{"ok":true}'], type = 'application/json', error, neverEnd = false } = {}) {
  const calls = [], writes = [], destroyed = [];
  const transport = (protocol) => ({ request(options, callback) {
    calls.push({ protocol, options });
    const request = new EventEmitter();
    request.write = (data) => writes.push(data);
    request.destroy = (err) => { destroyed.push(err); if (err) request.emit('error', err); };
    request.end = () => queueMicrotask(() => {
      if (error) { request.emit('error', error); return; }
      const response = new EventEmitter();
      response.statusCode = status; response.headers = { 'content-type': type };
      callback(response);
      for (const chunk of chunks) response.emit('data', Buffer.from(chunk));
      if (!neverEnd) response.emit('end');
    });
    return request;
  } });
  const api = load('packages/intake/src/http.js', { 'node:http': transport('http:'), 'node:https': transport('https:') });
  return { ...api, calls, writes, destroyed };
}
test('HTTP JSON request serializes UTF8 bytes, method, query and custom headers', async () => {
  const f = fixture();
  const out = await f.request('https://api.example.test:8443/path?q=a%20b', {
    json: { text: 'Grüße' }, headers: { 'x-synthetic': 'yes' }, timeoutMs: 100,
  });
  assert.equal(out.json.ok, true);
  const { protocol, options } = f.calls[0];
  assert.equal(protocol, 'https:'); assert.equal(options.port, '8443');
  assert.equal(options.path, '/path?q=a%20b'); assert.equal(options.method, 'POST');
  assert.equal(options.headers['content-length'], f.writes[0].length);
  assert.deepEqual(JSON.parse(f.writes[0]), { text: 'Grüße' });
  assert.equal(options.headers['x-synthetic'], 'yes');
});
test('HTTP default GET has no request body', async () => {
  const f = fixture(); await f.request('http://api.example.test/');
  assert.equal(f.calls[0].protocol, 'http:'); assert.equal(f.calls[0].options.method, 'GET');
  assert.equal(f.calls[0].options.headers.accept, 'application/json'); assert.deepEqual(f.writes, []);
});
test('HTTP raw body respects method and content type overrides', async () => {
  const f = fixture(); await f.request('https://api.example.test/', { method: 'PUT', body: Buffer.from([0, 255]),
    contentType: 'message/rfc822', userAgent: 'synthetic-test' });
  assert.deepEqual(f.writes[0], Buffer.from([0, 255]));
  assert.equal(f.calls[0].options.headers['content-type'], 'message/rfc822');
  assert.equal(f.calls[0].options.headers['user-agent'], 'synthetic-test');
});
for (const [type, text, expected] of [['application/json', '{bad', null], ['text/plain', '{"ok":true}', null],
  ['application/problem+json', '{"error":"synthetic"}', { error: 'synthetic' }]]) {
  test(`HTTP response parsing ${type} ${text}`, async () => {
    const f = fixture({ type, chunks: [text.slice(0, 2), text.slice(2)] });
    const result = await f.request('https://api.example.test/');
    assert.equal(result.text, text); assert.equal(result.bytes, Buffer.byteLength(text));
    assert.deepEqual(result.json, expected); assert.deepEqual(result.raw, Buffer.from(text));
  });
}
for (const status of [301, 404, 408, 429, 500]) test(`HTTP non-success ${status} becomes HttpError`, async () => {
  const f = fixture({ status, chunks: ['{"error":"synthetic failure"}'] });
  await assert.rejects(f.request('https://api.example.test/path'), (err) => {
    assert.ok(err instanceof f.HttpError); assert.equal(err.status, status);
    assert.deepEqual(err.body, { error: 'synthetic failure' }); return true;
  });
});
test('HTTP caller may inspect non-success response', async () => {
  const f = fixture({ status: 404 });
  assert.equal((await f.request('https://api.example.test/', { throwOnError: false })).status, 404);
});
test('HTTP network errors retain code and remain transient', async () => {
  const f = fixture({ error: Object.assign(new Error('synthetic reset'), { code: 'ECONNRESET' }) });
  await assert.rejects(f.request('https://api.example.test/'), { code: 'ECONNRESET', permanent: false });
});
test('HTTP deadline destroys transport and rejects once', async () => {
  const f = fixture({ chunks: [], neverEnd: true });
  await assert.rejects(f.request('https://api.example.test/', { timeoutMs: 5 }), { code: 'timeout', permanent: false });
  assert.equal(f.destroyed.length, 1);
});
test('HTTP rejects oversized response and destroys transport', async () => {
  const f = fixture({ chunks: ['123', '456'] });
  await assert.rejects(f.request('https://api.example.test/', { maxResponseBytes: 5 }), /response too large/);
  assert.equal(f.destroyed.length, 1);
});
test('HTTP accepts response exactly at byte limit', async () => {
  const f = fixture({ type: 'text/plain', chunks: ['123', '45'] });
  assert.equal((await f.request('https://api.example.test/', { maxResponseBytes: 5 })).bytes, 5);
});

test('strict xfail helper rejects XPASS', async () => {
  await assert.rejects(expectFailure(() => {}, 'unused'), /XPASS/);
});
test('strict xfail helper rejects unrelated runtime errors', async () => {
  await assert.rejects(expectFailure(() => { throw new TypeError('synthetic'); }, 'unused'), /unexpected exception/);
});
test('strict xfail helper rejects unrelated assertion errors', async () => {
  await assert.rejects(expectFailure(() => assert.fail('wrong assertion'), 'expected assertion'), /unexpected assertion/);
});
test('strict xfail helper accepts only the expected assertion', async () => {
  await expectFailure(() => assert.equal(1, 2, 'expected assertion'), 'expected assertion');
});

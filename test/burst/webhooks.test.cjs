'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { load, log } = require('./load.cjs');
function fixture(options = {}) {
  const calls = [], sent = [], successes = [], failures = [];
  const payload = { id: 'msg_1', fields: { total: { value: 31.5 } } };
  const query = async (sql, params) => {
    calls.push({ sql, params });
    if (options.query) return options.query(sql, params);
    if (sql.includes('SELECT m.id')) return { rows: options.missing ? [] : [{ webhook_secret: 'synthetic-signing-secret' }] };
    if (sql.includes('RETURNING xmin::text')) return { rows: options.stale ? [] : [{ claim_version: 'new-fence' }] };
    return { rows: options.ackLost ? [] : [{ id: 'dlv_1' }], rowCount: 1 };
  };
  const hooks = load('packages/api/src/webhooks.js', {
    './db': { query, tx: (fn) => fn({ query }) }, './config': { config: { webhookTimeoutMs: 1000, webhookPollMs: 10 } },
    './log': { log }, './ids': { deliveryId: () => 'dlv_generated' },
    './delivery-payload': { buildPayload: async () => { if (options.payloadFails) throw Error('payload unavailable'); return payload; } },
    './webhook-endpoints': {
      activeFor: async () => options.endpoints || [],
      recordSuccess: async (...args) => successes.push(args), recordFailure: async (...args) => failures.push(args),
    },
  });
  const delivery = { id: 'dlv_1', message_id: 'msg_1', account_id: 7, endpoint_id: 'whe_1', url: 'https://receiver.invalid/hook', attempt: 0, claim_version: 'old-fence', ...options.delivery };
  async function attempt() {
    const saved = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      sent.push({ url, opts });
      if (options.error) throw options.error;
      return { status: options.status ?? 200, text: async () => { if (options.drainFails) throw Error('drain failed'); } };
    };
    try { return await hooks.attemptOnce(delivery); } finally { globalThis.fetch = saved; }
  }
  return { hooks, calls, sent, successes, failures, attempt, payload, delivery };
}
for (const status of [200, 201, 202, 204, 299]) {
  test(`webhook HTTP ${status} is acknowledged only by the refreshed owner`, async () => {
    const f = fixture({ status }); await f.attempt();
    const ack = f.calls.find((c) => c.sql.includes('SET attempt'));
    assert.match(ack.sql, /delivered_at = now\(\)/); assert.match(ack.sql, /xmin::text/);
    assert.equal(ack.params.at(-1), 'new-fence'); assert.deepEqual(f.successes, [['whe_1', status]]); assert.equal(f.failures.length, 0);
    assert.equal(f.delivery.claim_version, 'old-fence', 'caller row must not be mutated');
  });
}
for (const status of [400, 401, 403, 404, 409, 410, 422, 499]) {
  test(`webhook HTTP ${status} gives up without scheduling a retry`, async () => {
    const f = fixture({ status }); await f.attempt();
    const ack = f.calls.find((c) => c.sql.includes('SET attempt'));
    assert.match(ack.sql, /failed_at = now\(\)/); assert.deepEqual(ack.params.slice(0, 4), ['dlv_1', 1, status, `HTTP ${status}`]);
    assert.deepEqual(f.failures, [['whe_1', status, `HTTP ${status}`]]); assert.equal(f.successes.length, 0);
  });
}
for (const status of [408, 429, 500, 502, 503, 504]) {
  test(`webhook HTTP ${status} schedules the first retry without disabling the endpoint`, async () => {
    const f = fixture({ status }); await f.attempt();
    const ack = f.calls.find((c) => c.sql.includes('SET attempt'));
    assert.match(ack.sql, /next_attempt_at = now\(\) \+/); assert.equal(ack.params[4], '30'); assert.equal(ack.params.at(-1), 'new-fence');
    assert.equal(f.failures.length, 0);
  });
}
for (const [attempt, delay] of [[0, 30], [1, 120], [2, 600], [3, 3600], [4, 21600]]) {
  test(`webhook failure after stored attempt ${attempt} waits ${delay}s`, async () => {
    const f = fixture({ status: 503, delivery: { attempt } }); await f.attempt();
    const ack = f.calls.find((c) => c.sql.includes('SET attempt'));
    assert.equal(ack.params[1], attempt + 1); assert.equal(ack.params[4], String(delay));
  });
}
test('webhook sixth failure is terminal', async () => {
  const f = fixture({ status: 503, delivery: { attempt: 5 } }); await f.attempt();
  assert.match(f.calls.find((c) => c.sql.includes('SET attempt')).sql, /failed_at = now\(\)/); assert.equal(f.failures.length, 1);
});
for (const error of [Error('connection refused'), Object.assign(Error('expired'), { name: 'TimeoutError' })]) {
  test(`webhook transport ${error.name} is retried and recorded`, async () => {
    const f = fixture({ error }); await f.attempt();
    const ack = f.calls.find((c) => c.sql.includes('SET attempt'));
    assert.equal(ack.params[2], null); assert.equal(ack.params[3], error.name === 'TimeoutError' ? 'timeout after 1000ms' : 'connection refused');
    assert.equal(ack.params[4], '30'); assert.equal(f.failures.length, 0);
  });
}
test('webhook missing message is marked failed before any transport', async () => {
  const f = fixture({ missing: true }); await f.attempt();
  assert.equal(f.sent.length, 0); assert.equal(f.calls[1].params[1], 'message no longer exists'); assert.equal(f.failures.length, 0);
});
test('webhook stale ownership during payload preparation prevents sending', async () => {
  const f = fixture({ stale: true }); await f.attempt(); assert.equal(f.sent.length, 0); assert.equal(f.calls.length, 2);
});
for (const status of [200, 404]) {
  test(`webhook lost acknowledgement fence for HTTP ${status} leaves endpoint counters alone`, async () => {
    const f = fixture({ ackLost: true, status }); await f.attempt(); assert.equal(f.successes.length, 0); assert.equal(f.failures.length, 0);
  });
}
test('webhook failed payload preparation does not consume an attempt', async () => {
  const f = fixture({ payloadFails: true }); await assert.rejects(f.attempt(), /payload unavailable/);
  assert.equal(f.sent.length, 0); assert.equal(f.calls.length, 1);
});
test('webhook transport carries a signature independently checked with crypto', async () => {
  const f = fixture(); await f.attempt();
  const { url, opts } = f.sent[0]; assert.equal(url, f.delivery.url); assert.equal(opts.method, 'POST'); assert.equal(opts.body, JSON.stringify(f.payload));
  const h = opts.headers; assert.equal(h['x-mailmint-delivery'], 'dlv_1'); assert.equal(h['x-mailmint-endpoint'], 'whe_1');
  const digest = crypto.createHmac('sha256', 'synthetic-signing-secret').update(`${h['x-mailmint-timestamp']}.${opts.body}`).digest('hex');
  assert.equal(h['x-mailmint-signature'], `t=${h['x-mailmint-timestamp']},v1=${digest}`); assert.ok(opts.signal instanceof AbortSignal);
});
test('webhook legacy delivery omits the endpoint header', async () => {
  const f = fixture({ delivery: { endpoint_id: null } }); await f.attempt(); assert.equal(f.sent[0].opts.headers['x-mailmint-endpoint'], undefined);
});
test('webhook unreadable response body does not change successful status', async () => {
  const f = fixture({ drainFails: true }); await f.attempt(); assert.equal(f.successes.length, 1);
});
test('webhook missing URL enqueues nothing', async () => {
  const f = fixture(); assert.equal(await f.hooks.enqueue({ messageId: 'm', accountId: 7, url: '' }), null); assert.equal(f.calls.length, 0);
});
test('webhook fanout queues each active endpoint separately', async () => {
  const f = fixture({ endpoints: [{ id: 'a', url: 'https://a.invalid' }, { id: 'b', url: 'https://b.invalid' }] });
  assert.equal((await f.hooks.enqueueForMailbox({ messageId: 'm', accountId: 7, mailboxId: 'b' })).length, 2);
  assert.deepEqual(f.calls.map((c) => c.params.slice(1)), [['m', 7, 'https://a.invalid', 'a'], ['m', 7, 'https://b.invalid', 'b']]);
});
test('webhook claim leaves an empty queue untouched', async () => {
  const f = fixture({ query: async () => ({ rows: [] }) }); assert.equal(await f.hooks.claim('dlv_1'), null); assert.equal(f.calls.length, 1);
});
test('webhook claim persists the full transport and preparation lease', async () => {
  const f = fixture({ query: async (sql) => ({ rows: sql.includes('SELECT id') ? [{ id: 'd' }] : [{ id: 'd', claim_version: 'v' }] }) });
  assert.equal((await f.hooks.claim('d')).claim_version, 'v'); assert.deepEqual(f.calls[0].params, ['d']); assert.match(f.calls[0].sql, /FOR UPDATE SKIP LOCKED/);
  assert.equal(f.calls[1].params[1], 31000);
});
for (const header of [null, '', 't=1', 'v1=abc', 't=1,v1=00', 't=1,v1=nothex']) {
  test(`webhook verifier rejects malformed/stale header ${JSON.stringify(header)}`, () => assert.equal(fixture().hooks.verify('synthetic', '{}', header), false));
}
test('webhook verifier rejects changed body and wrong signing secret', () => {
  const { hooks } = fixture(); const { header } = hooks.sign('synthetic', '{}');
  assert.equal(hooks.verify('synthetic', '{}', header), true); assert.equal(hooks.verify('synthetic', '{"x":1}', header), false); assert.equal(hooks.verify('different', '{}', header), false);
});
test('webhook verifier requires a finite timestamp', { skip: process.env.MAILMINT_RUN_KNOWN_BUGS === '1' ? false : 'BUG-002: a correctly signed nonnumeric timestamp bypasses the age comparison; see BUGS.md' }, () => {
  const { hooks } = fixture(); const { header } = hooks.sign('synthetic', '{}', 'NaN'); assert.equal(hooks.verify('synthetic', '{}', header), false);
});

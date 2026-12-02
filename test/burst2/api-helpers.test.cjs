'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load, log, errors, xfail } = require('./helpers.cjs');
const created = '2026-01-02T03:04:05.000Z';
const mailbox = { id: 'mbx_synthetic', account_id: 17 };
const row = { id: 'whe_synthetic', mailbox_id: mailbox.id, account_id: 17, url: 'https://receiver.example.test/hook',
  description: 'synthetic endpoint', active: true, secret: 'synthetic-secret-16', created_at: created,
  last_status: null, last_delivered_at: null, last_error: null, consecutive_failures: 0, disabled_at: null, disabled_reason: null };
function fixture(replies = []) {
  const calls = [];
  const query = async (sql, params) => {
    calls.push({ sql, params });
    assert.ok(replies.length, 'unexpected extra DB call');
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return { rows: reply };
  };
  const validate = (url) => {
    if (url == null || url === '') return null;
    assert.match(url, /^https:\/\//); return url.trim();
  };
  const api = load('packages/api/src/webhook-endpoints.js', { './db': { query }, './log': { log },
    './errors': errors, './mailboxes': { assertWebhookUrl: validate } });
  return { ...api, calls, replies };
}
test('public endpoint omits secret and normalizes timestamps', () => {
  const f = fixture(); const out = f.publicEndpoint(row);
  assert.equal(Object.hasOwn(out, 'secret'), false); assert.equal(out.created_at, created);
  assert.equal(out.last_delivered_at, null); assert.equal(out.disabled_at, null);
  assert.equal(Object.hasOwn(out, 'account_id'), false);
});
test('public endpoint includes secret only explicitly and renders delivery timestamps', () => {
  const f = fixture(); const out = f.publicEndpoint({ ...row, last_delivered_at: new Date(created), disabled_at: created }, { includeSecret: true });
  assert.equal(out.secret, row.secret); assert.equal(out.last_delivered_at, created); assert.equal(out.disabled_at, created);
});
test('endpoint create assigns generated identity and private secret', async () => {
  const f = fixture([[row]]); assert.equal(await f.create(mailbox, { url: row.url }), row);
  const p = f.calls[0].params;
  assert.match(p[0], /^whe_[0-9a-f]{32}$/); assert.deepEqual(p.slice(1, 4), [mailbox.id, 17, row.url]);
  assert.match(p[4], /^[0-9a-f]{48}$/); assert.equal(p[5], null); assert.equal(f.replies.length, 0);
});
test('endpoint create bounds description and preserves explicit secret', async () => {
  const f = fixture([[row]]); await f.create(mailbox, { url: row.url, description: 'x'.repeat(250), secret: row.secret });
  assert.equal(f.calls[0].params[4], row.secret); assert.equal(f.calls[0].params[5].length, 200);
});
for (const options of [{}, { url: '' }, { url: null }]) test(`endpoint create requires URL ${JSON.stringify(options)}`, async () => {
  const f = fixture(); await assert.rejects(f.create(mailbox, options), { status: 400, code: 'missing_url' });
  assert.equal(f.calls.length, 0);
});
test('endpoint create rejects short explicit secret', async () => {
  const f = fixture(); await assert.rejects(f.create(mailbox, { url: row.url, secret: 'short' }), { code: 'weak_webhook_secret' });
  assert.equal(f.calls.length, 0);
});
for (const method of ['listFor', 'activeFor']) test(`endpoint ${method} binds mailbox and returns rows`, async () => {
  const f = fixture([[row]]); assert.deepEqual(await f[method](mailbox.id), [row]);
  assert.deepEqual(f.calls[0].params, [mailbox.id]);
  assert.match(f.calls[0].sql, /ORDER BY created_at, id/);
  if (method === 'activeFor') assert.match(f.calls[0].sql, /active AND disabled_at IS NULL/);
});
test('endpoint get binds account and endpoint ids', async () => {
  const f = fixture([[row]]); assert.equal(await f.get(17, row.id), row);
  assert.deepEqual(f.calls[0].params, [row.id, 17]);
});
test('endpoint missing get returns typed not-found error', async () => {
  const f = fixture([[]]); await assert.rejects(f.get(17, row.id), { status: 404, code: 'webhook_not_found' });
});
test('endpoint no-op update returns existing row without write', async () => {
  const f = fixture([[row]]); assert.equal(await f.update(17, row.id, {}), row); assert.equal(f.calls.length, 1);
});
test('endpoint active update resets disable metadata', async () => {
  const f = fixture([[row], [row]]); await f.update(17, row.id, { active: true });
  assert.deepEqual(f.calls[1].params, [row.id, true]);
  assert.match(f.calls[1].sql, /consecutive_failures = 0, disabled_at = NULL, disabled_reason = NULL/);
});
test('endpoint deactivation does not reset failure history', async () => {
  const f = fixture([[row], [row]]); await f.update(17, row.id, { active: false });
  assert.deepEqual(f.calls[1].params, [row.id, false]); assert.doesNotMatch(f.calls[1].sql, /consecutive_failures/);
});
test('endpoint update binds all supplied fields', async () => {
  const f = fixture([[row], [row]]); await f.update(17, row.id, { url: row.url, description: 'y'.repeat(220), secret: row.secret });
  assert.deepEqual(f.calls[1].params, [row.id, row.url, 'y'.repeat(200), row.secret]);
});
test('endpoint null secret generates replacement', async () => {
  const f = fixture([[row], [row]]); await f.update(17, row.id, { secret: null, description: '' });
  assert.equal(f.calls[1].params[1], null); assert.match(f.calls[1].params[2], /^[0-9a-f]{48}$/);
});
xfail('MM2-003', 'endpoint update enforces the create-time secret length', async () => {
  const f = fixture([[row], [row]]);
  await assert.rejects(f.update(17, row.id, { secret: 'short' }), { code: 'weak_webhook_secret' },
    'short updated secret should be rejected');
}, 'Missing expected rejection: short updated secret should be rejected');
test('endpoint remove resolves account-owned row before deleting', async () => {
  const f = fixture([[row], []]); assert.deepEqual(await f.remove(17, row.id), { id: row.id, deleted: true });
  assert.match(f.calls[1].sql, /DELETE/); assert.deepEqual(f.calls[1].params, [row.id]);
});
test('endpoint missing remove performs no delete', async () => {
  const f = fixture([[]]); await assert.rejects(f.remove(17, row.id), { code: 'webhook_not_found' }); assert.equal(f.calls.length, 1);
});
test('endpoint recordSuccess is no-op without endpoint id', async () => {
  const f = fixture(); await f.recordSuccess(null, 200); assert.equal(f.calls.length, 0);
});
test('endpoint recordSuccess resets errors and tolerates DB failure', async () => {
  const f = fixture([new Error('synthetic DB unavailable')]); await f.recordSuccess(row.id, 204);
  assert.deepEqual(f.calls[0].params, [row.id, 204]); assert.match(f.calls[0].sql, /consecutive_failures = 0/);
});
test('endpoint recordFailure is no-op without endpoint id', async () => {
  const f = fixture(); await f.recordFailure(null, 500, 'synthetic'); assert.equal(f.calls.length, 0);
});
for (const [label, returned] of [['missing row', []], ['already disabled', [{ ...row, consecutive_failures: 20, disabled_at: created }]],
  ['below threshold', [{ ...row, consecutive_failures: 9 }]]]) {
  test(`endpoint failure does not disable ${label}`, async () => {
    const f = fixture([returned]); await f.recordFailure(row.id, 500, 'x'.repeat(400));
    assert.equal(f.calls.length, 1); assert.equal(f.calls[0].params[2].length, 300);
  });
}
test('endpoint failure at threshold disables it with explicit reason', async () => {
  const f = fixture([[{ ...row, consecutive_failures: 10 }], []]);
  await f.recordFailure(row.id, 503, null);
  assert.equal(f.calls.length, 2); assert.match(f.calls[1].sql, /active = false/);
  assert.deepEqual(f.calls[1].params, [row.id, '10 deliveries in a row exhausted their retries']);
});
test('endpoint failure tolerates DB update errors', async () => {
  const f = fixture([new Error('synthetic DB unavailable')]); await f.recordFailure(row.id, 503, 'unavailable');
  assert.equal(f.calls.length, 1);
});
test('alias null removes first endpoint only', async () => {
  const f = fixture([[row, { ...row, id: 'other' }], []]); assert.equal(await f.setAliasUrl(mailbox, null), null);
  assert.deepEqual(f.calls[1].params, [row.id]);
});
test('alias null with no endpoint performs no delete', async () => {
  const f = fixture([[]]); assert.equal(await f.setAliasUrl(mailbox, null), null); assert.equal(f.calls.length, 1);
});
test('alias url creates default endpoint when none exists', async () => {
  const f = fixture([[], [row]]); assert.equal(await f.setAliasUrl(mailbox, row.url), row);
  assert.equal(f.calls[1].params[5], 'default');
});
test('alias url reactivates first existing endpoint', async () => {
  const f = fixture([[row], [row]]); assert.equal(await f.setAliasUrl(mailbox, row.url), row);
  assert.match(f.calls[1].sql, /active = true/); assert.deepEqual(f.calls[1].params, [row.id, row.url]);
});
test('alias secret does nothing with no endpoint', async () => {
  const f = fixture([[]]); assert.equal(await f.setAliasSecret(mailbox, 'synthetic'), null); assert.equal(f.calls.length, 1);
});
test('alias secret updates only the first endpoint', async () => {
  const f = fixture([[row], [row]]); await f.setAliasSecret(mailbox, row.secret);
  assert.deepEqual(f.calls[1].params, [row.id, row.secret]);
});

test('delivery payload resolves mailbox and uses configured public base', async () => {
  const queries = [], renders = [];
  const message = { id: 'msg_synthetic', mb_id: 'mbx_synthetic', token: 'synthetic', slug: 'invoices', mb_name: 'Invoices' };
  const api = load('packages/api/src/delivery-payload.js', {
    './db': { query: async (...args) => { queries.push(args); return { rows: [message] }; } },
    './config': { config: { publicUrl: 'https://public.test' } },
    './messages': { renderResult: (...args) => { renders.push(args); return { rendered: true }; } },
  });
  assert.deepEqual(await api.buildPayload('msg_synthetic'), { rendered: true });
  assert.deepEqual(queries[0][1], ['msg_synthetic']);
  assert.deepEqual(renders, [[message, { id: 'mbx_synthetic', token: 'synthetic', slug: 'invoices', name: 'Invoices' },
    { base: 'https://public.test' }]]);
});
test('delivery payload reports vanished message without rendering', async () => {
  const api = load('packages/api/src/delivery-payload.js', {
    './db': { query: async () => ({ rows: [] }) }, './config': { config: {} },
    './messages': { renderResult: () => assert.fail('must not render vanished row') },
  });
  await assert.rejects(api.buildPayload('msg_synthetic'), /no longer exists/);
});

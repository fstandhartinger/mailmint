'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { load, log, errors } = require('./load.cjs');
function fixture(query = async () => ({ rows: [] }), bcrypt = {}) {
  const calls = [];
  const auth = load('packages/api/src/auth.js', {
    './db': { query: async (...args) => { calls.push(args); return query(...args); } },
    './config': { PLANS: { free: { quota: 10 } } }, './errors': errors, './log': { log },
    bcryptjs: { hash: async (s, cost) => `fake:${cost}:${s}`, compare: async (s, h) => h === `fake:10:${s}`, ...bcrypt },
  });
  return { auth, calls };
}
const req = (headers = {}) => ({ get: (name) => headers[name] });
const apiError = (code, status) => (e) => e.code === code && e.status === status;
for (const [label, headers, code] of [
  ['no headers', {}, 'missing_api_key'], ['empty bearer', { authorization: 'Bearer   ' }, 'missing_api_key'],
  ['unknown scheme', { authorization: 'Basic fake' }, 'missing_api_key'],
  ['invalid key', { 'x-api-key': 'wrong' }, 'invalid_api_key'],
  ['bearer priority', { authorization: 'Bearer wrong', 'x-api-key': 'mm_live_dummy' }, 'invalid_api_key'],
]) {
  test(`auth rejects ${label} before touching DB`, async () => {
    const { auth, calls } = fixture();
    await assert.rejects(auth.authenticate(req(headers)), apiError(code, 401)); assert.equal(calls.length, 0);
  });
}
for (const mode of ['live', 'test']) {
  for (const style of ['bearer', 'mixed bearer', 'x-api-key']) {
    test(`auth accepts salted ${mode} key through ${style}`, async () => {
      const key = `mm_${mode}_${'a'.repeat(32)}`;
      const salt = 'synthetic-salt';
      const digest = crypto.createHash('sha256').update(`${salt}:${key}`).digest('hex');
      const account = { id: 8, key_id: 4, hash: `${salt}$${digest}`, prefix: key.slice(0, 16), period_start: new Date().toISOString(), plan: 'free' };
      const { auth, calls } = fixture(async (sql) => ({ rows: sql.startsWith('SELECT k.') ? [{ ...account }] : [] }));
      const headers = style === 'x-api-key' ? { 'x-api-key': ` ${key} ` } : { authorization: `${style === 'bearer' ? 'Bearer' : 'bEaReR'} \t${key} ` };
      const out = await auth.authenticate(req(headers));
      assert.equal(out.id, 8); assert.equal(out.key_mode, mode); assert.equal(out.hash, undefined); assert.equal(out.key_id, undefined);
      assert.equal(calls[0][1][0], key.slice(0, 16));
      assert.match(calls[0][0], /revoked_at IS NULL/);
      assert.match(calls[1][0], /last_used_at/);
    });
  }
}
for (const hash of ['', '$abc', 'salt$', 'salt$00', 'salt$nothex', `salt$${'0'.repeat(64)}`]) {
  test(`auth ignores unmatched or malformed stored hash ${JSON.stringify(hash)}`, async () => {
    const { auth } = fixture(async () => ({ rows: [{ hash }] }));
    await assert.rejects(auth.authenticate(req({ 'x-api-key': 'mm_live_synthetic' })), apiError('invalid_api_key', 401));
  });
}
test('auth last-used telemetry failure does not invalidate a matched key', async () => {
  const key = 'mm_live_synthetic';
  const hash = `s$${crypto.createHash('sha256').update(`s:${key}`).digest('hex')}`;
  const { auth } = fixture(async (sql) => {
    if (sql.startsWith('UPDATE api_keys')) throw Error('injected telemetry outage');
    return { rows: [{ hash, id: 1, period_start: new Date().toISOString() }] };
  });
  assert.equal((await auth.authenticate(req({ 'x-api-key': key }))).id, 1);
});
for (const mode of ['live', 'test', 'unknown']) {
  test(`newApiKey ${mode} emits an opaque key of the documented shape`, () => {
    const { auth } = fixture();
    const key = auth.newApiKey(mode);
    assert.match(key, new RegExp(`^mm_${mode === 'test' ? 'test' : 'live'}_[A-Za-z0-9_-]{32}$`));
    assert.notEqual(key, auth.newApiKey(mode));
  });
}
test('issuing a key persists a digest and bounds the label', async () => {
  const { auth, calls } = fixture();
  const key = await auth.issueApiKey(2, '文'.repeat(90), 'test');
  const [, params] = calls[0];
  assert.equal(params[0], 2); assert.equal(params[1], key.slice(0, 16)); assert.equal(params[3].length, 60);
  assert.match(params[2], /^[0-9a-f]{24}\$[0-9a-f]{64}$/); assert.ok(!params[2].includes(key));
});
for (const [label, rows, expected] of [['matched', [{ id: 4, password_hash: 'fake:10:pass' }], 4], ['wrong password', [{ password_hash: 'wrong' }], null], ['absent', [], null]]) {
  test(`verifyLogin ${label} normalizes email`, async () => {
    const { auth, calls } = fixture(async () => ({ rows }));
    const out = await auth.verifyLogin('  TEST@EXAMPLE.INVALID ', 'pass');
    assert.equal(out && out.id, expected); assert.deepEqual(calls[0][1], ['test@example.invalid']);
  });
}
test('createAccount normalizes email and issues one live key', async () => {
  const { auth, calls } = fixture(async () => ({ rows: [{ id: 3 }] }));
  const out = await auth.createAccount(' TEST@EXAMPLE.INVALID ', 'synthetic-password');
  assert.equal(out.account.id, 3); assert.match(out.apiKey, /^mm_live_/);
  assert.deepEqual(calls[0][1], ['test@example.invalid', 'fake:10:synthetic-password', 10]);
  assert.equal(calls.length, 2);
});
for (const remaining of [0, 1, 200]) {
  test(`quota successful reservation reports remaining=${remaining}`, async () => {
    const { auth, calls } = fixture(async () => ({ rows: [{ used_month: 10, quota_month: 10 + remaining, plan: 'pro' }] }));
    assert.deepEqual(await auth.consumeQuota(9, 2), { ok: true, used: 10, limit: 10 + remaining, remaining, plan: 'pro' });
    assert.deepEqual(calls[0][1], [9, 2]); assert.match(calls[0][0], /used_month \+ \$2 <= quota_month/);
  });
}
for (const account of [null, { used_month: 10, quota_month: 10, plan: 'free' }, { used_month: 11, quota_month: 10, plan: 'pro' }]) {
  test(`quota rejects exhausted/missing account ${JSON.stringify(account)}`, async () => {
    const { auth, calls } = fixture(async (sql) => ({ rows: sql.startsWith('SELECT') && account ? [account] : [] }));
    const out = await auth.consumeQuota(9); assert.equal(out.ok, false); assert.equal(out.remaining, 0); assert.equal(calls.length, 2);
    await assert.rejects(auth.requireQuota({ id: 9 }), apiError('quota_exceeded', 402));
  });
}
test('test-mode parsing never reserves quota', async () => {
  const { auth, calls } = fixture();
  assert.deepEqual(await auth.requireQuota({ id: 1, key_mode: 'test' }), { ok: true, test: true, remaining: null }); assert.equal(calls.length, 0);
});
test('refund uses a zero floor and tolerates a DB outage', async () => {
  const { auth, calls } = fixture(async () => { throw Error('injected DB outage'); });
  await auth.refundQuota(7, 3); assert.match(calls[0][0], /GREATEST\(0, used_month - \$2\)/); assert.deepEqual(calls[0][1], [7, 3]);
});
test('current UTC quota period returns the original account without DB IO', async () => {
  const { auth, calls } = fixture(); const account = { period_start: new Date().toISOString() };
  assert.equal(await auth.rollPeriod(account), account); assert.equal(calls.length, 0);
});
test('old quota period resets through a UTC SQL boundary', async () => {
  const replacement = { id: 1, used_month: 0 };
  const { auth, calls } = fixture(async () => ({ rows: [replacement] }));
  assert.equal(await auth.rollPeriod({ id: 1, period_start: '2000-01-01' }), replacement);
  assert.match(calls[0][0], /AT TIME ZONE 'UTC'/);
});
for (const n of [0, 1]) {
  test(`revocation preserves the last key when ${n} active keys exist`, async () => {
    const { auth, calls } = fixture(async () => ({ rows: Array.from({ length: n }, () => ({})) }));
    await assert.rejects(auth.revokeApiKey(1, 'prefix'), apiError('last_key', 409)); assert.equal(calls.length, 1);
  });
}
test('revocation of one of several keys scopes the write to its account', async () => {
  const { auth, calls } = fixture(async () => ({ rows: [{}, {}], rowCount: 1 }));
  assert.equal(await auth.revokeApiKey(1, 'prefix'), 1); assert.deepEqual(calls[1][1], [1, 'prefix']); assert.match(calls[1][0], /revoked_at IS NULL/);
});
for (const [given, expected, ok] of [[undefined, '', false], ['', 'synthetic', false], ['same', 'same', true], ['same', 'different', false], ['€文', '€文', true], ['a', 'aa', false]]) {
  test(`internal shared-secret comparison ${JSON.stringify([given, expected])}`, () => assert.equal(fixture().auth.internalSecretMatches(given, expected), ok));
}
test('pending key reveal is consumed exactly once', async () => {
  let row;
  const { auth } = fixture(async (sql, params) => {
    if (sql.includes('INSERT INTO pending_key_reveals')) row = { ciphertext: params[1], fresh: true };
    if (sql.includes('RETURNING ciphertext')) { const saved = row; row = null; return { rows: saved ? [saved] : [] }; }
    return { rows: [] };
  });
  await auth.stashKeyForSession('session-one', 'synthetic-key');
  assert.ok(!row.ciphertext.includes('synthetic-key'));
  assert.equal(await auth.takeKeyForSession('session-one'), 'synthetic-key'); assert.equal(await auth.takeKeyForSession('session-one'), null);
});
for (const [label, row] of [['expired', { fresh: false, ciphertext: 'invalid' }], ['broken format', { fresh: true, ciphertext: 'bad' }], ['wrong version', { fresh: true, ciphertext: 'v2.a.b.c' }]]) {
  test(`pending key reveal ${label} returns null`, async () => assert.equal(await fixture(async () => ({ rows: [row] })).auth.takeKeyForSession('s'), null));
}
test('empty session identifiers do not access persistence', async () => {
  const { auth, calls } = fixture(); await auth.stashKeyForSession(null, 'unused');
  assert.equal(await auth.takeKeyForSession(null), null); assert.equal(await auth.accountForSession(''), null); assert.equal(calls.length, 0);
});

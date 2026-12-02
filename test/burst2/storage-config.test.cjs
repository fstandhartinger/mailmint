'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load, log } = require('./helpers.cjs');
const config = require('../../packages/intake/src/config');
const path = require('node:path');

test('intake config without providers has no connections', () => {
  assert.deepEqual(config.fromEnv({}), []);
  assert.equal(config.load({ env: {} }).apiUrl, 'http://127.0.0.1:3100');
});
test('IMAP env maps connection options and explicit TLS off', () => {
  assert.deepEqual(config.fromEnv({ IMAP_HOST: 'imap.example.test', IMAP_USER: 'synthetic', IMAP_PORT: '143',
    IMAP_TLS: '0', MAILBOX_TOKEN: 'synthetic-mailbox', IMAP_MARK_SEEN: '0', IMAP_UNSEEN_ONLY: '1' }), [{
    id: 'imap:synthetic@imap.example.test', provider: 'imap', mailbox_token: 'synthetic-mailbox',
    host: 'imap.example.test', port: 143, secure: false, user: 'synthetic', pass: undefined,
    accessToken: undefined, folder: 'INBOX', initial: 'new', markSeen: false, unseenOnly: true,
  }]);
});
test('IMAP env preserves unspecified transport defaults', () => {
  const [c] = config.fromEnv({ IMAP_HOST: 'imap.example.test' });
  assert.equal(c.secure, undefined); assert.equal(c.port, undefined); assert.equal(c.markSeen, true);
});
test('mailtm env supports credentials file with stable fallback id', () => {
  const [c] = config.fromEnv({ MAILTM_CREDENTIALS: '/synthetic/credentials.json', MAILBOX_TOKEN: 'box' });
  assert.equal(c.provider, 'mailtm'); assert.equal(c.id, 'mailtm:file');
  assert.equal(c.credentialsFile, '/synthetic/credentials.json');
});
test('env can describe both provider types', () => {
  assert.deepEqual(config.fromEnv({ IMAP_HOST: 'imap.test', MAILTM_ADDRESS: 'a@example.test' }).map((c) => c.provider), ['imap', 'mailtm']);
});
test('config requires destination mailbox on each connection', () => {
  assert.throws(() => config.load({ env: { IMAP_HOST: 'imap.test' } }), /has no mailbox_token/);
});
test('config explicit options override environment', () => {
  const c = config.load({ env: { MAILMINT_API_URL: 'https://env.test', INTERNAL_SECRET: 'synthetic-env' },
    apiUrl: 'https://option.test', internalSecret: 'synthetic-option', stateFile: '/synthetic/state.json' });
  assert.equal(c.apiUrl, 'https://option.test'); assert.equal(c.internalSecret, 'synthetic-option');
  assert.equal(c.stateFile, '/synthetic/state.json');
});
test('config file supplies global defaults and permits per-connection overrides', () => {
  const reads = [];
  const f = load('packages/intake/src/config.js', { 'node:fs': { readFileSync(file, encoding) {
    reads.push([file, encoding]);
    return JSON.stringify({ api_url: 'https://global.test', internal_secret: 'synthetic-file', connections: [
      { id: 'first', mailboxToken: 'box', apiUrl: 'https://specific.test' }, { id: 'second', mailbox_token: 'box2' },
    ] });
  } } });
  const result = f.load({ file: '/synthetic/config.json', env: { MAILMINT_API_URL: 'https://env.test' } });
  assert.deepEqual(reads, [['/synthetic/config.json', 'utf8']]);
  assert.equal(result.apiUrl, 'https://global.test');
  assert.equal(result.connections[0].apiUrl, 'https://specific.test');
  assert.equal(result.connections[1].apiUrl, 'https://global.test');
});
for (const value of ['{}', '{"connections":{}}', '{bad']) test(`config rejects malformed file ${value}`, () => {
  const f = load('packages/intake/src/config.js', { 'node:fs': { readFileSync: () => value } });
  assert.throws(() => f.load({ file: '/synthetic/config.json', env: {} }));
});

function storage({ disk = {}, request = async () => ({ json: {} }), failWrite = false } = {}) {
  const files = new Map(Object.entries(disk)); const operations = [];
  const fsp = {
    async readFile(file) {
      operations.push(['read', file]);
      if (!files.has(file)) throw Object.assign(new Error('synthetic missing'), { code: 'ENOENT' });
      return files.get(file);
    },
    async mkdir(dir, options) { operations.push(['mkdir', dir, options]); },
    async writeFile(file, data, options) {
      operations.push(['write', file, options]);
      if (failWrite) { failWrite = false; throw new Error('synthetic write failure'); }
      files.set(file, data);
    },
    async rename(from, to) { operations.push(['rename', from, to]); files.set(to, files.get(from)); files.delete(from); },
  };
  const fs = {
    mkdirSync: (dir, opts) => operations.push(['mkdirSync', dir, opts]),
    writeFileSync: (file, data, opts) => { operations.push(['writeSync', file, opts]); files.set(file, data); },
  };
  const api = load('packages/intake/src/state.js', { 'node:fs/promises': fsp, 'node:fs': fs, './http': { request } });
  return { ...api, files, operations };
}
test('emptyState returns independent mutable containers', () => {
  const f = storage(); const a = f.emptyState(), b = f.emptyState();
  a.seen.push('a'); a.stats.count = 1;
  assert.deepEqual(b, { validity: null, cursor: null, seen: [], seen_message_ids: [], updated_at: null, stats: {} });
});
test('pushBounded deduplicates, moves to tail and truncates oldest', () => {
  const f = storage(); const seen = ['1', '2', '3'];
  assert.equal(f.pushBounded(seen, 2, 3), seen); assert.deepEqual(seen, ['1', '3', '2']);
  f.pushBounded(seen, 4, 3); assert.deepEqual(seen, ['3', '2', '4']);
});
for (const input of [null, undefined]) test(`pushBounded ignores ${input}`, () => {
  const f = storage(); assert.deepEqual(f.pushBounded(['a'], input), ['a']);
});
test('idHash is deterministic normalized synthetic identity', () => {
  const f = storage(); const a = f.idHash('  <Synthetic@example.test> ');
  assert.match(a, /^[0-9a-f]{24}$/); assert.equal(a, f.idHash('<synthetic@example.test>'));
  assert.notEqual(a, f.idHash('<other@example.test>')); assert.equal(f.idHash(''), null);
});
test('file store initializes absent state without writing', async () => {
  const f = storage(); const s = new f.FileStateStore('/synthetic/state.json');
  assert.deepEqual(await s.get('connection'), f.emptyState());
  assert.equal(f.operations.length, 1);
});
test('file store atomically serializes updates to two connections', async () => {
  const f = storage(); const s = new f.FileStateStore('/synthetic/state.json');
  await Promise.all([s.set('a', { cursor: '1' }), s.set('b', { cursor: '2' })]);
  const saved = JSON.parse(f.files.get('/synthetic/state.json'));
  assert.equal(saved.connections.a.cursor, '1'); assert.equal(saved.connections.b.cursor, '2');
  assert.ok(Number.isFinite(Date.parse(saved.connections.a.updated_at)));
  assert.equal(f.files.size, 1);
  assert.deepEqual(f.operations.filter(([op]) => op === 'write').map(([, , options]) => options), [{ mode: 0o600 }, { mode: 0o600 }]);
  assert.equal(f.operations.filter(([op]) => op === 'rename').length, 2);
});
test('file store resumes its serialized chain after write failure', async () => {
  const f = storage({ failWrite: true }); const s = new f.FileStateStore('/synthetic/state.json');
  await assert.rejects(s.set('a', { cursor: '1' }), /write failure/);
  await s.set('a', { cursor: '2' });
  assert.equal(JSON.parse(f.files.get('/synthetic/state.json')).connections.a.cursor, '2');
});
test('file store propagates malformed on-disk JSON', async () => {
  const f = storage({ disk: { '/synthetic/state.json': '{bad' } });
  await assert.rejects(new f.FileStateStore('/synthetic/state.json').get('a'), SyntaxError);
});
test('file store fills missing connections and caches reads', async () => {
  const f = storage({ disk: { '/synthetic/state.json': '{"version":1}' } });
  const s = new f.FileStateStore('/synthetic/state.json');
  await s.get('a'); await s.get('b');
  assert.equal(f.operations.filter(([op]) => op === 'read').length, 1);
});
test('file store crash fallback writes private synthetic state', () => {
  const f = storage(); const s = new f.FileStateStore('/synthetic/state.json');
  s.setSync('a', { cursor: '3' });
  assert.equal(JSON.parse(f.files.get('/synthetic/state.json')).connections.a.cursor, '3');
  assert.deepEqual(f.operations.find(([op]) => op === 'writeSync')[2], { mode: 0o600 });
});
test('API state store encodes identity and merges state defaults', async () => {
  const calls = [];
  const f = storage({ request: async (...args) => { calls.push(args); return { json: { state: { cursor: '7' } } }; } });
  const s = new f.ApiStateStore({ apiUrl: 'https://api.test/', secret: 'synthetic', timeoutMs: 42 });
  const state = await s.get('a/b ?');
  assert.equal(state.cursor, '7'); assert.deepEqual(state.seen, []);
  assert.equal(calls[0][0], 'https://api.test/internal/connector-state?connection_id=a%2Fb%20%3F');
  assert.deepEqual(calls[0][1], { headers: { 'x-mailmint-internal': 'synthetic' }, timeoutMs: 42 });
});
test('API state store posts state unchanged and returns the input', async () => {
  let captured;
  const f = storage({ request: async (...args) => { captured = args; return {}; } });
  const s = new f.ApiStateStore({ apiUrl: 'https://api.test', secret: 'synthetic' });
  const state = { cursor: '9' }; assert.equal(await s.set('a', state), state);
  assert.deepEqual(captured[1].json, { connection_id: 'a', state }); assert.equal(captured[1].method, 'POST');
});
test('fallback probes failed API once and keeps serving local state', async () => {
  const f = storage(); let probes = 0, reads = 0;
  const s = new f.FallbackStateStore({ api: { get: async () => { probes++; throw new Error('offline'); } },
    file: { get: async () => { reads++; return { cursor: 'local' }; } }, logger: log });
  assert.equal((await s.get('a')).cursor, 'local'); await s.get('a');
  assert.equal(probes, 1); assert.equal(reads, 2); assert.equal(s.apiUsable, false);
});
test('fallback writes file before healthy API and returns local result', async () => {
  const f = storage(); const order = [];
  const s = new f.FallbackStateStore({ api: { get: async () => ({ cursor: 'remote' }),
    set: async () => order.push('api') }, file: { set: async () => { order.push('file'); return 'local'; } } });
  await s.get('a'); assert.equal(await s.set('a', {}), 'local'); assert.deepEqual(order, ['file', 'api']);
});
test('fallback disables remote writes after failure', async () => {
  const f = storage(); let writes = 0;
  const s = new f.FallbackStateStore({ api: { get: async () => ({}), set: async () => { writes++; throw new Error('offline'); } },
    file: { set: async () => 'saved' }, logger: log });
  await s.get('a'); assert.equal(await s.set('a', {}), 'saved'); await s.set('a', {});
  assert.equal(writes, 1); assert.equal(s.apiUsable, false);
});
test('fallback propagates local write failure without advancing API state', async () => {
  const f = storage(); let apiWrites = 0;
  const s = new f.FallbackStateStore({ api: { set: async () => apiWrites++ },
    file: { set: async () => { throw new Error('local write failed'); } } });
  s.apiUsable = true;
  await assert.rejects(s.set('a', {}), /local write failed/); assert.equal(apiWrites, 0);
});
for (const [apiUrl, secret, kind] of [[null, null, 'file'], ['https://api.test', '', 'file'],
  ['https://api.test', 'synthetic', 'fallback']]) test(`createStore ${kind} with secret ${Boolean(secret)}`, () => {
  const f = storage(); assert.equal(f.createStore({ apiUrl, secret, file: path.join('/synthetic', 'state.json') }).kind, kind);
});

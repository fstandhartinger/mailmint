'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const crypto = require('node:crypto');
const plumbing = require('../../packages/smtpd/src/adapters/http');
const adapters = require('../../packages/smtpd/src/adapters');
const raw = 'From: Sender <sender@example.test>\r\nTo: <box@example.test>\r\n\r\nbody\r\n';
const req = (body, contentType = 'message/rfc822', headers = {}, url = '/') => ({
  body, url, headers: { 'content-type': contentType, ...headers },
});
const jsonReq = (body, headers) => req(JSON.stringify(body), 'application/json', headers);
function multipart(parts, boundary = 'syntheticboundaryabc') {
  const chunks = [];
  for (const p of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"` +
      (p.filename === undefined ? '' : `; filename="${p.filename}"`) + '\r\n' +
      (p.type ? `Content-Type: ${p.type}\r\n` : '') + '\r\n'));
    chunks.push(Buffer.isBuffer(p.value) ? p.value : Buffer.from(p.value));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return req(Buffer.concat(chunks), `multipart/form-data; boundary=${boundary}`);
}

for (const [label, input] of [
  ['Buffer', Buffer.from('abc')], ['string', 'abc'], ['rawBody', { rawBody: Buffer.from('abc') }],
  ['body buffer', { body: Buffer.from('abc') }], ['body string', { body: 'abc' }],
  ['arrayBuffer', { arrayBuffer: async () => Uint8Array.from([97, 98, 99]).buffer }],
  ['stream', () => Readable.from([Buffer.from('a'), Buffer.from('bc')])],
]) test(`readBody accepts ${label}`, async () => {
  assert.deepEqual(await plumbing.readBody(typeof input === 'function' ? input() : input), Buffer.from('abc'));
});
test('readBody prioritizes rawBody over parsed body', async () => {
  assert.equal((await plumbing.readBody({ rawBody: Buffer.from('raw'), body: 'parsed' })).toString(), 'raw');
});
test('readBody rejects unreadable requests', async () => {
  await assert.rejects(plumbing.readBody({}), /cannot read a body/);
});
test('readBody enforces stream limit and destroys the stream', async () => {
  const stream = Readable.from([Buffer.from('abcd')]);
  await assert.rejects(plumbing.readBody(stream, { maxBytes: 3 }), { statusCode: 413 });
  assert.equal(stream.destroyed, true);
});
test('readBody permits exactly the stream limit', async () => {
  assert.equal((await plumbing.readBody(Readable.from([Buffer.from('abc')]), { maxBytes: 3 })).length, 3);
});
test('readBody propagates source errors', async () => {
  const stream = new Readable({ read() { this.destroy(new Error('synthetic read failure')); } });
  await assert.rejects(plumbing.readBody(stream), /synthetic read failure/);
});
test('MM2-001: prebuffered bodies obey the same byte limit as streams', async () => {
  await assert.rejects(plumbing.readBody({ rawBody: Buffer.from('abcd') }, { maxBytes: 3 }),
    { statusCode: 413 }, 'prebuffered body should reject above its byte cap');
});

for (const [label, headers, expected] of [
  ['absent', undefined, undefined], ['lowercase object', { 'x-example': 'a' }, 'a'],
  ['array', { 'x-example': ['first', 'second'] }, 'first'],
  ['fetch Headers', new Headers({ 'x-example': 'fetch' }), 'fetch'],
]) test(`headerOf handles ${label}`, () => assert.equal(plumbing.headerOf({ headers }, 'x-example'), expected));
for (const [ct, expected] of [
  ['multipart/form-data; boundary=ABCxyz', 'ABCxyz'],
  ['multipart/form-data; boundary="AbC"; charset=utf-8', 'AbC'],
  ['application/json', null], ['multipart/form-data; boundary= token ', 'token'],
]) test(`boundaryOf ${JSON.stringify(ct)}`, () => assert.equal(plumbing.boundaryOf(ct), expected));
for (const [ct, body, kind] of [
  ['application/json; charset=utf-8', '{"ok":true}', 'json'],
  ['application/json', '{bad', 'invalid'],
  ['application/x-www-form-urlencoded', 'name=a+b&name=last&empty=', 'form'],
  ['message/rfc822', raw, 'raw'],
]) test(`readForm normalizes ${kind}`, async () => {
  const out = await plumbing.readForm(req(body, ct));
  assert.deepEqual(out.raw, Buffer.from(body));
  if (kind === 'json') assert.deepEqual(out.json, { ok: true });
  else assert.equal(out.json, null);
  if (kind === 'form') assert.deepEqual({ ...out.fields }, { name: 'last', empty: '' });
  else assert.deepEqual({ ...out.fields }, {});
});
test('readForm requires multipart boundary', async () => {
  await assert.rejects(plumbing.readForm(req('abc', 'multipart/form-data')), /without a boundary/);
});
test('multipart preserves bytes and field Unicode', async () => {
  const bytes = Buffer.from([0, 255, 13, 10, 128]);
  const out = await plumbing.readForm(multipart([
    { name: 'field', value: 'Grüße' }, { name: 'file', filename: 'mail.eml', type: 'message/rfc822', value: bytes },
  ]));
  assert.equal(out.fields.field, 'Grüße');
  assert.deepEqual(out.files.file, { filename: 'mail.eml', contentType: 'message/rfc822', data: bytes });
});
test('multipart no matching delimiter returns empty maps', () => {
  const out = plumbing.parseMultipart(Buffer.from('not a form'), 'missing');
  assert.deepEqual(Object.keys(out.fields), []);
  assert.deepEqual(Object.keys(out.files), []);
});
test('multipart safely stores prototype-like field names', async () => {
  const out = await plumbing.readForm(multipart([{ name: '__proto__', value: 'synthetic' }]));
  assert.equal(out.fields.__proto__, 'synthetic');
  assert.equal(Object.getPrototypeOf(out.fields), null);
});
test('multipart supports empty filenames as file parts', async () => {
  const out = await plumbing.readForm(multipart([{ name: 'file', filename: '', value: '' }]));
  assert.equal(out.files.file.filename, '');
  assert.equal(out.files.file.data.length, 0);
});
test('multipart accepts repeated fields using last value', async () => {
  const out = await plumbing.readForm(multipart([{ name: 'a', value: 'first' }, { name: 'a', value: 'last' }]));
  assert.equal(out.fields.a, 'last');
});
test('MM2-001: every prebuffered body shape and a declared oversize arrayBuffer obey the byte limit', async () => {
  for (const req of [Buffer.from('abcd'), 'abcd', { body: Buffer.from('abcd') }, { body: 'abcd' },
    { arrayBuffer: async () => new Uint8Array(4).buffer }]) {
    await assert.rejects(plumbing.readBody(req, { maxBytes: 3 }), { statusCode: 413 });
  }
  let read = false;
  await assert.rejects(plumbing.readBody({ headers: { 'content-length': '4' }, arrayBuffer: async () => { read = true; return new ArrayBuffer(4); } }, { maxBytes: 3 }), { statusCode: 413 });
  assert.equal(read, false);
  assert.deepEqual(await plumbing.readBody({ rawBody: Buffer.from('abc') }, { maxBytes: 3 }), Buffer.from('abc'));
});
test('MM2-002: readForm preserves case-sensitive multipart boundary', async () => {
  const out = await plumbing.readForm(multipart([{ name: 'message', value: raw }], 'MixedCaseBoundary'));
  assert.equal(out.fields.message, raw, 'mixed-case boundary must keep its field');
});

for (const [input, output] of [
  ['a\nb', 'a\r\nb'], ['a\rb', 'a\r\nb'], ['a\r\nb', 'a\r\nb'], ['', ''],
]) test(`toCrlf normalizes ${JSON.stringify(input)}`, () => {
  assert.deepEqual(plumbing.toCrlf(Buffer.from(input)), Buffer.from(output));
});
test('toCrlf preserves non-newline binary octets', () => {
  assert.deepEqual(plumbing.toCrlf(Buffer.from([0, 128, 255])), Buffer.from([0, 128, 255]));
});
for (const [input, expected] of [
  [null, []], [' <a@example.test>, b@example.test, ', ['a@example.test', 'b@example.test']],
  [['<a@example.test>', '', null], ['a@example.test']],
]) test(`recipient normalization ${JSON.stringify(input)}`, () => assert.deepEqual(plumbing.asArray(input), expected));
test('envelope defaults nullable transport properties', () => {
  assert.deepEqual(plumbing.envelope({}), { from: '', to: [], helo: null, remote_ip: null, tls: null });
});
test('envelope strips angles and retains explicit TLS false', () => {
  assert.deepEqual(plumbing.envelope({ from: '<a@example.test>', to: '<b@example.test>', tls: false,
    helo: 'mail.test', remoteIp: '192.0.2.1' }),
  { from: 'a@example.test', to: ['b@example.test'], tls: false, helo: 'mail.test', remote_ip: '192.0.2.1' });
});
for (const name of ['generic', 'cloudflare', 'cloudmailin', 'mailgun']) {
  test(`adapter registry resolves ${name} without case sensitivity`, () => {
    assert.equal(adapters.get(name.toUpperCase()), adapters[name]);
  });
}
test('adapter registry rejects unknown names', () => assert.throws(() => adapters.get('absent'), /unknown intake adapter/));

for (const key of ['raw', 'raw_mime', 'message', 'raw_mime_base64']) test(`generic JSON supports ${key}`, async () => {
  const out = await adapters.generic.parse(jsonReq({ [key]: key.endsWith('base64') ? Buffer.from(raw).toString('base64') : raw,
    envelope: { from: 'envelope@example.test', to: ['recipient@example.test'], tls: false } }));
  assert.deepEqual(out.rawMime, Buffer.from(raw));
  assert.equal(out.envelope.from, 'envelope@example.test');
  assert.deepEqual(out.envelope.to, ['recipient@example.test']);
  assert.equal(out.envelope.tls, false);
});
test('generic falls back to MIME From and To', async () => {
  const out = await adapters.generic.parse(req(raw));
  assert.equal(out.envelope.from, 'sender@example.test');
  assert.deepEqual(out.envelope.to, ['box@example.test']);
});
test('generic prefers explicit headers to query recipients', async () => {
  const out = await adapters.generic.parse(req(raw, 'message/rfc822', {
    'x-mailmint-to': 'header@example.test', 'x-mailmint-source': 'synthetic',
  }, '/?to=query@example.test&from=query-sender@example.test'));
  assert.equal(out.envelope.from, 'query-sender@example.test');
  assert.deepEqual(out.envelope.to, ['header@example.test']);
  assert.equal(out.meta.source, 'synthetic');
});
test('generic accepts repeated to query values', async () => {
  const out = await adapters.generic.parse(req(raw, undefined, {}, '/?to=a@example.test&to=b@example.test'));
  assert.deepEqual(out.envelope.to, ['a@example.test', 'b@example.test']);
});
test('generic rejects empty MIME', async () => assert.rejects(adapters.generic.parse(req('')), { statusCode: 400 }));
for (const name of ['generic', 'cloudflare', 'cloudmailin']) {
  test(`${name} rejects missing configured secret before reading body`, async () => {
    await assert.rejects(adapters[name].parse({ headers: {} }, { secret: 'synthetic-shared' }), { statusCode: 401 });
  });
  test(`${name} accepts exact synthetic shared secret`, async () => {
    const request = name === 'cloudmailin' ? jsonReq({ raw_message: raw }, { 'x-cloudmailin-secret': 'synthetic-shared' })
      : req(raw, undefined, { 'x-mailmint-secret': 'synthetic-shared' });
    assert.deepEqual((await adapters[name].parse(request, { secret: 'synthetic-shared' })).rawMime, Buffer.from(raw));
  });
}
for (const [size, expected, mismatch] of [['0', null, false], ['NaN', null, false], ['-1', null, false],
  [String(Buffer.byteLength(raw)), Buffer.byteLength(raw), false], ['1', 1, true]]) {
  test(`cloudflare declared size ${size}`, async () => {
    const out = await adapters.cloudflare.parse(req(raw, undefined, { 'x-mailmint-size': size }));
    assert.equal(out.meta.declared_size, expected);
    assert.equal(out.meta.size_mismatch, mismatch);
    assert.equal(out.envelope.tls, true);
  });
}
test('cloudflare rejects empty body', async () => assert.rejects(adapters.cloudflare.parse(req('')), { statusCode: 400 }));
for (const key of ['raw_message', 'raw', 'message']) test(`cloudmailin JSON supports ${key}`, async () => {
  const out = await adapters.cloudmailin.parse(jsonReq({ [key]: raw, envelope: {
    from: 'a@example.test', recipients: ['b@example.test'], helo_domain: 'mail.test', tls: false, spf: 'pass',
  } }));
  assert.deepEqual(out.rawMime, Buffer.from(raw));
  assert.deepEqual(out.envelope.to, ['b@example.test']);
  assert.equal(out.envelope.helo, 'mail.test');
  assert.equal(out.meta.reported_spf, 'pass');
});
test('cloudmailin rejects JSON missing raw MIME', async () => {
  await assert.rejects(adapters.cloudmailin.parse(jsonReq({ text: 'not raw' })), { statusCode: 422 });
});
test('cloudmailin urlencoded envelope preserves explicit false TLS', async () => {
  const form = new URLSearchParams({ message: raw, 'envelope[from]': '<a@example.test>',
    'envelope[to]': 'b@example.test', 'envelope[tls]': 'false' });
  const out = await adapters.cloudmailin.parse(req(form.toString(), 'application/x-www-form-urlencoded'));
  assert.equal(out.envelope.from, 'a@example.test');
  assert.equal(out.envelope.tls, false);
});
const now = 1800000000000;
const signingKey = 'synthetic-signing-key';
const signed = (offset = 0) => {
  const timestamp = String(now / 1000 + offset), token = 'synthetic-token';
  return { timestamp, token, signature: crypto.createHmac('sha256', signingKey).update(timestamp + token).digest('hex') };
};
for (const offset of [-301, -300, 0, 300, 301]) test(`mailgun timestamp skew ${offset}s`, () => {
  assert.equal(adapters.mailgun.verifySignature(signed(offset), signingKey, { now }).ok, Math.abs(offset) <= 300);
});
for (const field of ['timestamp', 'token', 'signature']) test(`mailgun requires ${field}`, () => {
  assert.deepEqual(adapters.mailgun.verifySignature({ ...signed(), [field]: '' }, signingKey, { now }),
    { ok: false, reason: 'missing signature fields' });
});
test('mailgun rejects nonnumeric timestamp', () => {
  assert.deepEqual(adapters.mailgun.verifySignature({ ...signed(), timestamp: 'NaN' }, signingKey, { now }),
    { ok: false, reason: 'stale timestamp' });
});
test('mailgun rejects same-length mismatched signature', () => {
  assert.deepEqual(adapters.mailgun.verifySignature({ ...signed(), signature: '0'.repeat(64) }, signingKey, { now }),
    { ok: false, reason: 'signature mismatch' });
});
test('mailgun authenticates and decodes urlencoded raw MIME', async () => {
  const form = new URLSearchParams({ ...signed(), 'body-mime': raw, sender: 'a@example.test', recipient: 'b@example.test' });
  const out = await adapters.mailgun.parse(req(form.toString(), 'application/x-www-form-urlencoded'), { signingKey, now });
  assert.deepEqual(out.rawMime, Buffer.from(raw));
  assert.equal(out.envelope.from, 'a@example.test');
  assert.equal(out.meta.source, 'mailgun');
});
test('mailgun rejects missing raw MIME', async () => {
  await assert.rejects(adapters.mailgun.parse(req('sender=a', 'application/x-www-form-urlencoded')), { statusCode: 422 });
});

'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const docs = require('../../packages/docs/src');
const { decodeText, htmlToText, decodeEntities } = require('../../packages/docs/src/plain');
const { resolveLimits, DEFAULTS } = require('../../packages/docs/src/limits');
const { parseDelimited } = require('../../packages/docs/src/csv');
const opts = { ocr: false };
for (const [label, attachment] of [
  ['missing attachment', undefined], ['null attachment', null], ['missing buffer', {}],
  ['empty buffer', { buffer: Buffer.alloc(0) }], ['empty base64', { buffer: '' }],
  ['unsupported buffer', { buffer: 42 }], ['empty typed array', { buffer: new Uint8Array() }],
]) {
  test(`attachment ${label} returns an explicit empty result`, async () => {
    const out = await docs.extractAttachment(attachment, opts);
    assert.equal(out.kind, 'empty'); assert.equal(out.text, ''); assert.deepEqual(out.tables, []); assert.ok(out.meta.warnings.includes('empty_attachment'));
  });
}
for (const [label, buffer] of [
  ['Buffer', Buffer.from('Hello 文 €')], ['Uint8Array', new Uint8Array(Buffer.from('Hello 文 €'))],
  ['base64', Buffer.from('Hello 文 €').toString('base64')], ['JSON Buffer', { type: 'Buffer', data: [...Buffer.from('Hello 文 €')] }],
]) {
  test(`attachment ${label} input preserves Unicode text`, async () => {
    const out = await docs.extractAttachment({ buffer, filename: 'notes.txt' }, opts); assert.equal(out.text, 'Hello 文 €'); assert.equal(out.meta.charset, 'utf-8');
  });
}
for (const [filename, buffer, contentType] of [
  ['a.txt', Buffer.from('abcdef')], ['a.csv', Buffer.from('A,B\n1,2')], ['a.html', Buffer.from('<p>abc</p>')],
  ['a.json', Buffer.from('{"x":1}')], ['a.xml', Buffer.from('<x>1</x>')], ['a.eml', Buffer.from('From: a@b\nTo: c@d\nSubject: e\n\nx')],
  ['a.pdf', Buffer.from('%PDF-1.7\nbroken')], ['a.png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])],
]) {
  test(`attachment ${filename} is refused before extraction above byte cap`, async () => {
    const out = await docs.extractAttachment({ buffer, filename, contentType }, { ...opts, limits: { maxBytes: buffer.length - 1 } });
    assert.equal(out.text, ''); assert.deepEqual(out.tables, []); assert.deepEqual(out.meta.warnings, ['attachment_too_large']); assert.equal(out.meta.ocr, false);
  });
}
test('attachment exact byte limit is accepted and text is explicitly truncated', async () => {
  const out = await docs.extractAttachment({ buffer: Buffer.from('a'.repeat(1024 * 1024)), filename: 'large.txt' }, { ...opts, limits: { maxBytes: 1024 * 1024, maxTextChars: 100 } });
  assert.equal(out.text.length, 100); assert.ok(out.meta.warnings.includes('text_truncated')); assert.ok(!out.meta.warnings.includes('attachment_too_large'));
});
for (const filename of ['a.txt', 'a.csv', 'a.html', 'a.json', 'a.xml', 'a.eml']) {
  test(`attachment ${filename} honors text length option`, async () => {
    const text = filename.endsWith('html') ? '<p>abcdefghij</p>' : 'abcdefghij';
    const out = await docs.extractAttachment({ buffer: Buffer.from(text), filename }, { ...opts, limits: { maxTextChars: 5 } });
    assert.equal(out.text, 'abcde'); assert.ok(out.meta.warnings.includes('text_truncated'));
  });
}
for (const [label, buffer, hint, expected, charset] of [
  ['UTF8 BOM wins', Buffer.from([0xef, 0xbb, 0xbf, 0xc3, 0xa9]), 'latin1', 'é', 'utf-8'],
  ['UTF16 LE BOM', Buffer.from([0xff, 0xfe, 0x41, 0, 0xac, 0x20]), null, 'A€', 'utf-16le'],
  ['UTF16 BE BOM', Buffer.from([0xfe, 0xff, 0, 0x41, 0x20, 0xac]), null, 'A€', 'utf-16be'],
  ['UTF16 LE hint', Buffer.from([0x41, 0, 0xac, 0x20]), 'utf16le', 'A€', 'utf-16le'],
  ['UTF16 BE hint', Buffer.from([0, 0x41, 0x20, 0xac]), 'utf16be', 'A€', 'utf-16be'],
  ['CP1252 hint', Buffer.from([0x80, 0x91, 0x92]), 'cp1252', '€‘’', 'windows-1252'],
  ['Latin1 alias', Buffer.from([0x80, 0xe9]), 'ISO-8859-1', '€é', 'windows-1252'],
  ['fallback invalid UTF8', Buffer.from([0x93, 0x78, 0x94]), null, '“x”', 'windows-1252'],
  ['unknown hint with valid UTF8', Buffer.from('€'), 'unknown-encoding', '€', 'utf-8'],
  ['normal UTF8', Buffer.from('東京 café 😀'), 'UTF-8', '東京 café 😀', 'utf-8'],
]) {
  test(`document charset ${label}`, () => {
    const before = Buffer.from(buffer); assert.deepEqual(decodeText(buffer, hint), { text: expected, charset }); assert.deepEqual(buffer, before);
  });
}
for (const [delimiter, ending] of [[',', '\n'], [';', '\r\n'], ['\t', '\r'], ['|', '\n']]) {
  test(`CSV quoted delimiter and line ending ${JSON.stringify([delimiter, ending])}`, () => {
    const source = `Item${delimiter}Note${ending}Widget${delimiter}"a${delimiter}b"${ending}`;
    assert.deepEqual(parseDelimited(source).rows, [['Item', 'Note'], ['Widget', `a${delimiter}b`]]);
  });
}
test('CSV embedded newlines and escaped quotes survive parsing', () => {
  assert.deepEqual(parseDelimited('A,B\r\n1,"line 1\r\nline ""2"""\r\n').rows, [['A', 'B'], ['1', 'line 1\r\nline "2"']]);
});
test('CSV capped output declares both returned and total row counts', async () => {
  const out = await docs.extractAttachment({ buffer: Buffer.from('Name,Qty\nA,1\nB,2\nC,3\n'), filename: 'a.csv' }, { ...opts, limits: { maxTableRows: 2 } });
  assert.equal(out.tables[0].row_count, 2); assert.equal(out.tables[0].total_rows, 3); assert.equal(out.tables[0].truncated, true);
});
test('HTML extraction removes noncontent and decodes astral entities', () => {
  assert.equal(htmlToText('<head><title>hidden</title></head><script>hidden</script><style>hidden</style><!--hidden--><p>A &amp; B &#x1F600;</p>'), 'A & B 😀');
});
for (const [entity, value] of [['&#0;', '&#0;'], ['&#x110000;', '&#x110000;'], ['&unknown;', '&unknown;'], ['&EURO;', '€'], ['&#65;', 'A']]) {
  test(`HTML entity boundary ${entity}`, () => assert.equal(decodeEntities(entity), value));
}
for (const value of [0, -1, NaN, Infinity, '10', null, false]) {
  test(`document limits ignore invalid override ${String(value)}`, () => assert.equal(resolveLimits({ maxBytes: value }).maxBytes, DEFAULTS.maxBytes));
}
test('document limits return a fresh object and retain valid overrides', () => {
  const out = resolveLimits({ maxBytes: 50 }); out.maxTextChars = 1;
  assert.equal(out.maxBytes, 50); assert.equal(resolveLimits().maxTextChars, DEFAULTS.maxTextChars);
});
test('image OCR disabled option exits before any provider call', async () => {
  const out = await docs.extractAttachment({ buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), filename: 'scan.png' }, opts);
  assert.equal(out.kind, 'image'); assert.equal(out.pages, 1); assert.ok(out.meta.warnings.includes('ocr_disabled'));
});
test('image OCR without credentials explains unavailable result', async () => {
  const out = await docs.extractAttachment({ buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), filename: 'scan.png' }, { ocr: true });
  assert.ok(out.meta.warnings.includes('ocr_unavailable:no_google_api_key')); assert.equal(out.meta.ocr, false);
});
test('nested message passthrough warns and preserves original text', async () => {
  const text = 'From: a@example.invalid\r\nTo: b@example.invalid\r\nSubject: 文\r\n\r\nHello';
  const out = await docs.extractAttachment({ buffer: Buffer.from(text), filename: 'forward.eml' }, opts);
  assert.equal(out.kind, 'message'); assert.equal(out.text, text); assert.ok(out.meta.warnings.includes('nested_message'));
});
test('truncated OOXML containers return warnings without throwing', async () => {
  for (const filename of ['broken.xlsx', 'broken.docx']) {
    const out = await docs.extractAttachment({ buffer: Buffer.from('PK\x03\x04'), filename }, opts);
    assert.equal(out.text, ''); assert.ok(out.meta.warnings.length > 0);
  }
});
test('UTF8 replacement character is preserved as valid text', { skip: process.env.MAILMINT_RUN_KNOWN_BUGS === '1' ? false : 'BUG-003: valid U+FFFD is treated as invalid UTF8 and decoded as CP1252; see BUGS.md' }, () => {
  assert.deepEqual(decodeText(Buffer.from('before � after')), { text: 'before � after', charset: 'utf-8' });
});
test('table headers remain unique after a generated suffix collides', { skip: process.env.MAILMINT_RUN_KNOWN_BUGS === '1' ? false : 'BUG-004: headers a,a,a_2 overwrite one records value; see BUGS.md' }, () => {
  const table = docs.makeTable('csv', 0, ['a', 'a', 'a_2'], [['first', 'second', 'third']]); assert.equal(new Set(table.headers).size, 3);
});

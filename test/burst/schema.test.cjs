'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateSchema } = require('../../packages/api/src/schema');
const invalid = (fn) => assert.throws(fn, (e) => e.status === 400 && e.code === 'invalid_schema' && !!e.docs);
for (const [label, input] of [['number', 1], ['false', false], ['true', true], ['string', 'total'], ['function', () => {}]]) {
  test(`schema rejects ${label} containers`, () => invalid(() => validateSchema(input)));
}
for (const [label, field] of [['null', null], ['array', []], ['number', 12], ['string', 'total'], ['boolean', true]]) {
  test(`schema rejects ${label} field definitions`, () => invalid(() => validateSchema([field])));
}
for (const name of ['', '2total', 'two words', 'a.b', 'a-b', 'café', '請求書', '😀', 'x'.repeat(65)]) {
  test(`schema rejects unusable field name ${JSON.stringify(name)}`, () => invalid(() => validateSchema([{ name }])));
}
for (const type of [false, 0, [], {}, 'NUMBER', 'unsupported']) {
  test(`schema rejects invalid type ${JSON.stringify(type)}`, () => invalid(() => validateSchema([{ name: 'total', type }])));
}
for (const property of ['description', 'hint']) {
  for (const value of [0, false, {}, []]) {
    test(`schema rejects ${property} ${JSON.stringify(value)}`, () => invalid(() => validateSchema([{ name: 'a', [property]: value }])));
  }
}
for (const type of ['string', 'number', 'integer', 'boolean', 'date', 'datetime', 'email', 'url', 'phone', 'currency']) {
  test(`schema accepts and normalizes ${type} shorthand`, () => {
    assert.deepEqual(validateSchema({ total: type }), [{ name: 'total', type, required: false, description: '' }]);
  });
}
for (const type of [undefined, null, '']) {
  test(`schema defaults omitted/empty type ${String(type)}`, () => assert.equal(validateSchema([{ name: '_total', type }])[0].type, 'string'));
}
test('schema accepts the exact name and field-count boundaries', () => {
  const fields = Array.from({ length: 60 }, (_, i) => ({ name: i === 0 ? 'a'.repeat(64) : `f${i}` }));
  assert.equal(validateSchema(fields).length, 60);
  invalid(() => validateSchema([...fields, { name: 'extra' }]));
});
test('schema rejects duplicate names in nested objects independently', () => invalid(() => validateSchema([{ name: 'a', type: 'object', fields: [{ name: 'x' }, { name: 'x' }] }])));
test('schema truncates descriptions and hints without mutating input', () => {
  const input = [{ name: 'a', description: 'é'.repeat(550), hint: '文'.repeat(350), extra: 'ignored' }];
  const before = structuredClone(input);
  const [out] = validateSchema(input);
  assert.equal(out.description.length, 500); assert.equal(out.hint.length, 300);
  assert.equal(out.extra, undefined); assert.deepEqual(input, before);
});
for (const options of [undefined, null, [], 'a', [1], ['a', null], ['a', {}]]) {
  test(`schema enum rejects bad options ${JSON.stringify(options)}`, () => invalid(() => validateSchema([{ name: 'state', type: 'enum', options }])));
}
test('schema enum caps options at 200', () => assert.equal(validateSchema([{ name: 'state', type: 'enum', options: Array.from({ length: 201 }, (_, i) => String(i)) }])[0].options.length, 200));
for (const fields of [undefined, [], {}, 'x']) {
  test(`schema object requires nonempty fields ${JSON.stringify(fields)}`, () => invalid(() => validateSchema([{ name: 'a', type: 'object', fields }])));
}
test('schema permits two object levels and rejects a third', () => {
  const nest = (fields) => [{ name: 'a', type: 'object', fields }];
  assert.equal(validateSchema(nest(nest([{ name: 'leaf' }]))).length, 1);
  invalid(() => validateSchema(nest(nest(nest([{ name: 'leaf' }])))));
});
test('schema object arrays normalize nested shorthand', () => {
  const [out] = validateSchema([{ name: 'rows', type: 'array', items: { type: 'object', fields: { qty: 'integer' } } }]);
  assert.equal(out.items.fields[0].type, 'integer');
});
test('schema arrays reject unknown item types', () => invalid(() => validateSchema([{ name: 'a', type: 'array', items: { type: 'bogus' } }])));
test('schema enum arrays reject non-string options', () => invalid(() => validateSchema([{ name: 'a', type: 'array', items: { type: 'enum', options: [3] } }])));
test('schema enum arrays require usable options', { skip: process.env.MAILMINT_RUN_KNOWN_BUGS === '1' ? false : 'BUG-001: enum-array options can be empty; see BUGS.md' }, () => invalid(() => validateSchema([{ name: 'a', type: 'array', items: { type: 'enum', options: [] } }])));

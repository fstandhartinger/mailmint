'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { load, log, errors } = require('../burst/load.cjs');

// Node's TODO allows unexpected passes. This helper deliberately fails on XPASS
// and only accepts the precise AssertionError from the desired-behavior check.
async function expectFailure(check, message) {
  let observed;
  try { await check(); } catch (err) { observed = err; }
  assert.ok(observed, 'XPASS: the known bug changed; remove the strict xfail');
  assert.equal(observed.code, 'ERR_ASSERTION', 'unexpected exception in bug reproduction');
  assert.ok(observed.message.startsWith(message), `unexpected assertion: ${observed.message}`);
}
function xfail(id, title, check, message) {
  test(`XFAIL ${id}: ${title}`, async () => {
    if (process.env.MAILMINT2_DIAGNOSE_BUGS === '1') return check();
    return expectFailure(check, message);
  });
}
module.exports = { load, log, errors, xfail, expectFailure };

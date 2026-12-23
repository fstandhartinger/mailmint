'use strict';

// A former inbound domain keeps delivering to the same mailboxes, while every
// published address shows the current one.

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.INBOUND_LEGACY_DOMAINS = ' Old.MailMint.test ';
process.env.INBOUND_LEGACY_UNTIL = '2999-01-09';
const H = require('./helpers');
const { query } = require('../src/db');

test.before(() => H.start());
test.after(() => H.stop());

test('current and former domain resolve to one mailbox; only the current one is shown', async () => {
  const { key, cookie, accountId } = await H.newAccount();
  const mailbox = await H.newMailbox(key);
  assert.equal(mailbox.address, `${mailbox.token}@${H.config.inboundDomain}`);

  for (const domain of [H.config.inboundDomain, 'old.mailmint.test']) {
    const { res, json } = await H.internal('/internal/resolve', { to: `${mailbox.token}+t@${domain}` });
    assert.equal(res.status, 200, domain);
    assert.equal(json.mailbox_id, mailbox.id);
    assert.equal(json.domain, H.config.inboundDomain);
  }
  const other = await H.internal('/internal/resolve', { to: `${mailbox.token}@elsewhere.test` });
  assert.equal(other.res.status, 404);

  // Only an account that predates the change is told about it.
  const fresh = async () => (await H.req('/dashboard', { cookie })).text;
  await query(`UPDATE accounts SET created_at = '2027-02-01' WHERE id = $1`, [accountId]);
  assert.ok(!(await fresh()).includes('have a new domain'));
  await query(`UPDATE accounts SET created_at = '2026-09-01' WHERE id = $1`, [accountId]);
  assert.match(await fresh(), /have a new domain[\s\S]*@old\.mailmint\.test[\s\S]*9 January 2999/);
});

'use strict';
// Preload before test discovery/imports. No service credentials or sockets.
for (const name of Object.keys(process.env)) {
  if (/(?:_KEY|_TOKEN|_SECRET)$/.test(name) || /^(?:DATABASE_URL|MAILMINT_TEST_DATABASE_URL|MAILMINT_LIVE_DNS)$/.test(name)) process.env[name] = '';
}
process.env.LOG_LEVEL = 'silent';
process.env.MAILMINT_LLM_EXTRA_PROVIDERS = '';
const blocked = () => { throw new Error('OFFLINE_TEST: network is disabled; mock the transport'); };
globalThis.fetch = blocked;
for (const name of ['node:http', 'node:https']) {
  const mod = require(name);
  mod.request = blocked;
  mod.get = blocked;
}
require('node:net').Socket.prototype.connect = blocked;
require('node:net').Server.prototype.listen = blocked;
require('node:tls').connect = blocked;
require('node:dgram').createSocket = blocked;
for (const name of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveTxt', 'resolveMx', 'reverse']) {
  require('node:dns')[name] = blocked;
  require('node:dns').promises[name] = blocked;
}

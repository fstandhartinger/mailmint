'use strict';
// Explicit, reviewed offline baseline: excludes DB/listener/live-mailbox suites.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const files = [];
for (const pkg of ['parser', 'docs']) {
  for (const f of fs.readdirSync(path.join(root, 'packages', pkg, 'test')).sort()) {
    if (f.endsWith('.test.js')) files.push(`packages/${pkg}/test/${f}`);
  }
}
for (const f of fs.readdirSync(path.join(root, 'packages/api/test')).sort()) {
  if (!/\.test\.(?:js|cjs)$/.test(f) || ['admin-stats-cache.test.js', 'openapi.test.js'].includes(f)) continue;
  const source = fs.readFileSync(path.join(root, 'packages/api/test', f), 'utf8');
  if (/require\(['"]\.\/helpers['"]\)/.test(source) || source.includes('/app/packages/')) continue;
  files.push(`packages/api/test/${f}`);
}
files.push('packages/intake/test/forwarding.test.js', 'packages/intake/test/imap-wire.test.js');
for (const f of ['address', 'spam', 'spf', 'dkim', 'dmarc']) files.push(`packages/smtpd/test/${f}.test.js`);
if (!process.argv.includes('--baseline')) {
  for (const f of fs.readdirSync(__dirname).sort()) if (f.endsWith('.test.cjs')) files.push(`test/burst/${f}`);
}
console.log(`Offline selection: ${files.length} test files; external transport and socket listeners blocked.`);
const child = spawnSync(process.execPath, [
  '--require', './test/burst/offline.cjs', '--test', '--test-concurrency=1', '--test-timeout=15000',
  '--experimental-test-coverage', '--test-coverage-exclude=**/node_modules/**', '--test-coverage-include=**/src/**', '--test-coverage-include=**/shared/**',
  ...files,
], { cwd: root, env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=2048 --require=' + path.join(__dirname, 'offline.cjs') }, stdio: 'inherit' });
if (child.error) throw child.error;
process.exitCode = child.status === null ? 1 : child.status;

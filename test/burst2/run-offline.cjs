'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const files = [];
// Keep the same reviewed integration-free selection as round one's runner.
if (!process.argv.includes('--new-only') && !process.argv.includes('--diagnose')) {
  for (const pkg of ['parser', 'docs']) {
    for (const name of fs.readdirSync(path.join(root, 'packages', pkg, 'test')).sort()) {
      if (name.endsWith('.test.js')) files.push(`packages/${pkg}/test/${name}`);
    }
  }
  for (const name of fs.readdirSync(path.join(root, 'packages/api/test')).sort()) {
    if (!/\.test\.(?:js|cjs)$/.test(name) || ['admin-stats-cache.test.js', 'openapi.test.js'].includes(name)) continue;
    const source = fs.readFileSync(path.join(root, 'packages/api/test', name), 'utf8');
    if (/require\(['"]\.\/helpers['"]\)/.test(source) || source.includes('/app/packages/')) continue;
    files.push(`packages/api/test/${name}`);
  }
  files.push('packages/intake/test/forwarding.test.js', 'packages/intake/test/imap-wire.test.js');
  for (const name of ['address', 'spam', 'spf', 'dkim', 'dmarc']) files.push(`packages/smtpd/test/${name}.test.js`);
  for (const name of fs.readdirSync(path.join(root, 'test/burst')).sort()) {
    if (name.endsWith('.test.cjs')) files.push(`test/burst/${name}`);
  }
}
if (!process.argv.includes('--baseline')) {
  for (const name of fs.readdirSync(__dirname).sort()) {
    if (name.endsWith('.test.cjs')) files.push(`test/burst2/${name}`);
  }
}
const diagnose = process.argv.includes('--diagnose');
console.log(`Round-two offline selection: ${files.length} files; network and listeners disabled.`);
const result = spawnSync(process.execPath, [
  '--experimental-vm-modules',
  '--require', './test/burst/offline.cjs', '--test', '--test-concurrency=1', '--test-timeout=15000',
  ...(diagnose ? ['--test-name-pattern=^XFAIL MM2-'] : []),
  '--experimental-test-coverage', '--test-coverage-exclude=**/node_modules/**',
  '--test-coverage-include=**/src/**', '--test-coverage-include=**/shared/**', ...files,
], { cwd: root, env: { ...process.env,
  ...(diagnose ? { MAILMINT2_DIAGNOSE_BUGS: '1' } : {}),
  NODE_OPTIONS: '--max-old-space-size=2048 --require=' + path.join(root, 'test/burst/offline.cjs'),
}, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status === null ? 1 : result.status;

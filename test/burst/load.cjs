'use strict';
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const root = path.resolve(__dirname, '../..');
// Compile the original file under its real filename for coverage. Each fixture
// gets a fresh module and explicit dependencies; no shared require.cache edits.
function load(relative, mocks) {
  const filename = path.join(root, relative);
  const mod = new Module(filename, module);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const realRequire = mod.require.bind(mod);
  mod.require = (name) => {
    if (Object.hasOwn(mocks, name)) return mocks[name];
    if (name.startsWith('node:')) return realRequire(name);
    throw new Error(`Unmocked dependency in ${relative}: ${name}`);
  };
  mod._compile(fs.readFileSync(filename, 'utf8'), filename);
  return mod.exports;
}
const log = { info() {}, warn() {}, error() {}, debug() {}, withRequestId: (_, fn) => fn() };
const errors = require('../../packages/api/src/errors');
module.exports = { load, log, errors };

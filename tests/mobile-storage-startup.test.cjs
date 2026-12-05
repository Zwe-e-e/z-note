'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const main = fs.readFileSync(path.join(__dirname, '../app/js/main.js'), 'utf8');

test('a phone with unavailable durable storage shows recovery instead of an editable temporary notebook', async () => {
  const calls = [], shown = [];
  const ZN = {
    mobile: { prepare() { calls.push('prepare'); } },
    store: { async init() { calls.push('storage'); }, memoryOnly: true },
    templates: { seed() { calls.push('seed'); } },
    shell: { init() { calls.push('editor'); } },
    util: { h: (tag, ...children) => ({ tag, children }) }
  };
  vm.runInNewContext(main, { window: { ZN, addEventListener() {} }, console: { error() {} },
    document: { getElementById: () => ({ appendChild: x => shown.push(x), set innerHTML(_) {} }) } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['prepare', 'storage']);
  assert.equal(shown.length, 1);
  assert.match(JSON.stringify(shown), /could not open this phone’s saved notebook storage/);
  assert.match(JSON.stringify(shown), /Do not delete the app/);
});

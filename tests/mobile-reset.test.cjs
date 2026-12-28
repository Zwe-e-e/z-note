'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../app/js/settings.js'), 'utf8');

function harness(mobile, connected) {
  const actions = [], dialogs = [], notices = [], buttons = [];
  function h(tag, ...args) {
    if (tag.includes('button.btn') && args.at(-1)?.startsWith('Start a fresh')) buttons.push(args[0]);
    return { append() {}, querySelectorAll: () => [] };
  }
  const ZN = {
    mobile, util: { h, clear: body => body }, icon() {}, go() {},
    sync: { dir: connected ? { name: 'Test notebook' } : null, pane() {}, resetAll() { actions.push('cloud'); } },
    store: { settings: {}, live: () => [], trashed: () => [], listBlobs: async () => [], on() {},
      async flush() {}, wipeLocal() { actions.push('local'); } },
    templates: { seed() {} },
    ui: { modal(options) { dialogs.push(options); return { close() {} }; }, toast(msg) { notices.push(msg); } }
  };
  vm.runInNewContext(source, { window: { ZN } });
  ZN.settings.open('data');
  return { ZN, buttons, actions, notices, async confirm() {
    await buttons[0].onclick();
    dialogs.at(-1).buttons.find(b => b.danger).onClick();
    await new Promise(resolve => setImmediate(resolve));
  } };
}

test('mobile hides Start over during sync and blocks a stale reset control', async () => {
  const active = harness(true, true);
  assert.equal(active.buttons.length, 0);
  const stale = harness(true, false);
  stale.ZN.sync.dir = { name: 'Test notebook' };
  await stale.confirm();
  assert.deepEqual(stale.actions, []);
  assert.match(stale.notices[0], /Disconnect in Sync & backup/);
});

test('offline mobile reset and existing desktop reset still work after confirmation', async () => {
  const phone = harness(true, false), desktop = harness(false, true);
  await phone.confirm();
  await desktop.confirm();
  assert.deepEqual(phone.actions, ['local']);
  assert.deepEqual(desktop.actions, ['cloud']);
});

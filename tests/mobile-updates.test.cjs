'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const mobileSource = fs.readFileSync(path.join(__dirname, '../app/js/mobile.js'), 'utf8');
const androidSource = fs.readFileSync(path.join(__dirname, '../android/web/android.js'), 'utf8');

function node(tag, ...parts) {
  const attributes = parts[0] && typeof parts[0] === 'object' && !parts[0].tag ? parts.shift() : {};
  return { tag, attributes, children: parts };
}
function textOf(value) {
  return typeof value === 'string' ? value : (value?.children || []).map(textOf).join(' ');
}
function harness(platform, distribution) {
  const calls = [], classes = [], listeners = [], opened = [];
  const originalUpdates = { pane: () => 'desktop', open: () => 'desktop' };
  const ZN = { util: { h: node }, version: '2.8.0', sync: {}, store: {},
    updates: originalUpdates, settings: { open: page => opened.push(page) }, ai: { init() {} } };
  const bridge = { postMessage(raw) {
    const message = JSON.parse(raw); calls.push(message);
    bridge.onmessage({ data: JSON.stringify({ id: message.id, ok: true, result: {} }) });
  } };
  const window = { ZN };
  if (platform === 'android') window.ZNoteAndroid = bridge;
  else if (platform === 'ios') window.ZNoteMobileConfig = { platform, bridge, distribution };
  const context = vm.createContext({ window, document: {
    documentElement: { classList: { add: (...values) => classes.push(...values) } },
    addEventListener: (...values) => listeners.push(values)
  }, Blob, File, DOMException, Uint8Array, atob, btoa, setTimeout, clearTimeout });
  if (platform === 'android') {
    vm.runInContext(androidSource, context);
    // The release build adds this flag only to its staged Android bridge.
    if (distribution) window.ZNoteMobileConfig.distribution = distribution;
  }
  const desktopPane = originalUpdates.pane;
  vm.runInContext(mobileSource, context);
  if (ZN.mobile) ZN.mobile.prepare();
  return { ZN, calls, classes, listeners, opened, desktopPane };
}

test('Google Play build directs updates to its Play listing and never offers APK installation', async () => {
  const env = harness('android', 'google-play');
  const pane = env.ZN.updates.pane(), text = textOf(pane);
  assert.equal(env.ZN.android.distribution, 'google-play');
  assert.match(text, /Install updates through Google Play/);
  assert.match(text, /Keep Z Note installed to preserve your notes/);
  assert.doesNotMatch(text, /APK|GitHub|Open Z Note releases/);
  const button = pane.children.find(child => child.tag === 'button.btn');
  assert.equal(textOf(button), 'Open Google Play');
  await button.attributes.onclick();
  assert.deepEqual(env.calls.map(({ method, args }) => ({ method, args })), [{
    method: 'app.openExternal', args: { url: 'https://play.google.com/store/apps/details?id=io.github.zweeee.znote' }
  }]);
  env.ZN.updates.open();
  assert.deepEqual(env.opened, ['updates']);
  assert.equal(env.ZN.ai, null);
});

test('direct APK previews retain their existing update route without the Play build flag', async () => {
  for (const distribution of [undefined, 'preview', 'unknown']) {
    const env = harness('android', distribution), pane = env.ZN.updates.pane();
    assert.equal(env.ZN.android.distribution, 'preview');
    assert.match(textOf(pane), /Install future APKs over this app/);
    assert.doesNotMatch(textOf(pane), /Open Google Play/);
    await pane.children.find(child => child.tag === 'button.btn').attributes.onclick();
    assert.equal(env.calls[0].args.url, 'https://github.com/Zwe-e-e/z-note/releases');
  }
});

test('iPhone updates keep TestFlight instructions even if given an Android distribution flag', () => {
  const env = harness('ios', 'google-play');
  assert.match(textOf(env.ZN.updates.pane()), /TestFlight or App Store/);
  assert.doesNotMatch(textOf(env.ZN.updates.pane()), /Google Play|Install future APKs|preview|Open Z Note releases/);
  assert.equal(env.ZN.android, undefined);
});

test('Apple and Play offer privacy and support without a cloud connection', async () => {
  for (const platform of ['ios', 'android']) {
    const env = harness(platform, 'google-play');
    env.ZN.ui = { modal: options => options };
    const modal = env.ZN.mobile.openPrivacy();
    assert.match(textOf(modal.body[1]), /all your notebooks/);
    assert.match(textOf(modal.body[1]), /Google Drive/);
    assert.doesNotMatch(modal.body.map(textOf).join(' '), /OneDrive|Microsoft/i);
    const group = modal.body.find(item => item.tag === 'div.set-actions');
    assert.deepEqual(group.children.map(textOf), ['Privacy policy', 'Support']);
    for (const button of group.children) await button.attributes.onclick();
    assert.deepEqual(env.calls.map(({ method, args }) => [method, args.url]), [
      ['app.openExternal', 'https://zwe-e-e.github.io/z-note/privacy.html'],
      ['app.openExternal', 'https://zwe-e-e.github.io/z-note/support.html']
    ]);
  }
});

test('desktop update controls remain untouched without a native mobile bridge', () => {
  const env = harness();
  assert.equal(env.ZN.mobile, undefined);
  assert.equal(env.ZN.updates.pane, env.desktopPane);
  assert.deepEqual(env.classes, []);
  assert.deepEqual(env.listeners, []);
});

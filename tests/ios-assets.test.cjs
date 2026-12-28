'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { stage, version } = require('../scripts/stage-ios-assets.cjs');
function temporary(t) {
  const parent = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'znote-ios-assets-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), parent);
    assert.ok(path.basename(dir).startsWith('znote-ios-assets-'));
    fs.rmSync(dir, { recursive: true });
  });
  return dir;
}
test('iPhone assets contain only app code, licenses, and the current version', t => {
  const dir = temporary(t), result = stage(dir);
  assert.equal(result.version, version);
  assert.ok(result.files.includes('ios.js'));
  assert.ok(result.files.includes('app/js/mobile.js'));
  assert.ok(result.files.includes('app/js/google-drive.js'));
  assert.ok(!result.files.some(name => /notebook|backup|native|\.exe$|\.zip$|\.keystore$/i.test(name) && !/awake-native|update-native/.test(name)));
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'asset-manifest.json')));
  for (const [name, hash] of Object.entries(manifest.files)) {
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex'), hash, name);
  }
  assert.ok(fs.readFileSync(path.join(dir, 'app/js/version.js'), 'utf8').includes("window.ZN.version = '" + version + "';"));
  assert.equal(manifest.version, version);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'app/js/settings.js')), fs.readFileSync(path.join(__dirname, '../app/js/settings.js')), 'The bundle must include the current backup/restore fixes');
  assert.equal(result.count, Object.keys(manifest.files).length + 1);
});
test('iPhone entry uses external scripts with the mobile bridge before app boot', t => {
  const dir = temporary(t); stage(dir);
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /<script\s*>/);
  assert.ok(html.indexOf('ios.js') < html.indexOf('app/js/mobile.js'));
  assert.ok(html.indexOf('app/js/google-drive.js') > 0 && html.indexOf('app/js/google-drive.js') < html.indexOf('app/js/mobile.js'));
  assert.ok(html.indexOf('app/js/mobile.js') < html.indexOf('app/js/main.js'));
  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /app\/css\/mobile\.css/);
  assert.doesNotMatch(html, /android\.js/);
});
test('asset staging refuses to package or delete an unexpected existing file', t => {
  const dir = temporary(t), unexpected = path.join(dir, 'personal-note.json');
  fs.writeFileSync(unexpected, 'keep me');
  assert.throws(() => stage(dir), /Unexpected file/);
  assert.equal(fs.readFileSync(unexpected, 'utf8'), 'keep me');
  assert.equal(fs.existsSync(path.join(dir, 'index.html')), false);
});
test('asset staging refuses the source root and notebook folders', () => {
  assert.throws(() => stage(path.join(__dirname, '..')), /dedicated app asset/);
  assert.throws(() => stage(path.join(__dirname, '..', 'Z Note notebook')), /dedicated app asset/);
});

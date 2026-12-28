'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const root = path.resolve(__dirname, '..');

test('native OneDrive sign-in, diagnostics and fresh-folder policy pass executable Swift tests', {
  skip: process.platform !== 'darwin' ? 'Requires the macOS Swift toolchain; runs in iOS preview validation.' : false,
  timeout: 120000
}, t => {
  const parent = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'znote-onedrive-native-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), parent);
    assert.ok(path.basename(dir).startsWith('znote-onedrive-native-'));
    fs.rmSync(dir, { recursive: true });
  });
  const executable = path.join(dir, 'onedrive-safety-tests');
  const compile = cp.spawnSync('xcrun', ['swiftc', '-swift-version', '5', '-parse-as-library',
    path.join(root, 'ios/ZNote/NativeError.swift'), path.join(root, 'ios/ZNote/OneDriveSafety.swift'),
    path.join(__dirname, 'fixtures/OneDriveSafetyTests.swift'), '-o', executable], { encoding: 'utf8', timeout: 90000 });
  assert.equal(compile.status, 0, compile.error?.message || compile.stderr || compile.stdout);
  const result = cp.spawnSync(executable, [], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  assert.match(result.stdout, /15 scenario groups passed/);
  t.diagnostic(result.stdout.trim());
});

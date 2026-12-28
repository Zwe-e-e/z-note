'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const native = path.resolve(__dirname, '../ios/ZNote');

test('iOS validates Google Drive notebook folders and file metadata offline', {
  skip: process.platform !== 'darwin' ? 'Requires the macOS Swift toolchain.' : false, timeout: 120000
}, t => {
  const parent = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'znote-google-folder-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), parent);
    assert.ok(path.basename(dir).startsWith('znote-google-folder-'));
    fs.rmSync(dir, { recursive: true });
  });
  const executable = path.join(dir, 'folder-tests');
  const compile = cp.spawnSync('xcrun', ['swiftc', '-swift-version', '5', '-parse-as-library',
    path.join(native, 'NativeError.swift'), path.join(native, 'GoogleDriveSafety.swift'),
    path.join(native, 'GoogleFolderSafety.swift'), path.join(__dirname, 'fixtures/GoogleFolderSafetyTests.swift'),
    '-o', executable], { encoding: 'utf8', timeout: 90000 });
  assert.equal(compile.status, 0, compile.error?.message || compile.stderr || compile.stdout);
  const result = cp.spawnSync(executable, [], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  assert.match(result.stdout, /Google Drive folder safety scenarios passed/);
});

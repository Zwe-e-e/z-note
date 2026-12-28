'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const native = path.resolve(__dirname, '../ios/ZNote');
const source = name => fs.readFileSync(path.join(native, name), 'utf8');

test('iOS registers both Drive clients and uses the Google iOS callback from the bundled client ID', () => {
  const plist = source('Info.plist');
  const [, id] = plist.match(/<key>GIDClientID<\/key>\s*<string>([^<]+)<\/string>/);
  assert.match(id, /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/);
  assert.ok(plist.includes('<string>' + id.split('.').reverse().join('.') + '</string>'));
  assert.ok(plist.includes('<string>io.github.zweeee.znote.ios</string>'));
  const project = source('../ZNote.xcodeproj/project.pbxproj');
  for (const filename of ['GoogleDriveClient.swift', 'GoogleDriveSafety.swift', 'GoogleFolderSafety.swift', 'OneDriveClient.swift']) {
    assert.ok(project.includes(filename + ' in Sources'));
    assert.ok(project.includes('path = ' + filename + ';'));
  }
  const controller = source('ZNoteViewController.swift');
  assert.ok(controller.includes('google ?? GoogleDriveClient('));
  assert.ok(controller.includes('client.handle(method: method, args: args)'));
  assert.ok(controller.includes('google?.resetEditor()'));
  assert.ok(controller.includes('drive.handle(method: method, args: args)'));
  const swift = source('GoogleDriveClient.swift') + source('GoogleDriveSafety.swift');
  assert.deepEqual(swift.match(/https:\/\/www\.googleapis\.com\/auth\/[\w.-]+/g),
    ['https://www.googleapis.com/auth/drive.file', 'https://www.googleapis.com/auth/drive']);
  assert.ok(swift.includes('"scope": folderMode ? Safety.folderScope : Safety.scope'));
  assert.ok(swift.includes('folderMode ? "pc-folder-v1" : "account-v1"'));
  assert.ok(swift.includes('if folderMode { return try await handleFolder(method, args) }'));
  assert.doesNotMatch(swift, /client_secret|print\(|NSLog\(/);
});

test('iOS Google OAuth, snapshot validators, byte ranges and upload destinations pass offline Swift tests', {
  skip: process.platform !== 'darwin' ? 'Requires the macOS Swift toolchain.' : false, timeout: 120000
}, t => {
  const parent = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'znote-google-native-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), parent);
    assert.ok(path.basename(dir).startsWith('znote-google-native-'));
    fs.rmSync(dir, { recursive: true });
  });
  const executable = path.join(dir, 'safety-tests');
  const compile = cp.spawnSync('xcrun', ['swiftc', '-swift-version', '5', '-parse-as-library',
    path.join(native, 'NativeError.swift'), path.join(native, 'GoogleDriveSafety.swift'),
    path.join(__dirname, 'fixtures/GoogleDriveSafetyTests.swift'), '-o', executable], { encoding: 'utf8', timeout: 90000 });
  assert.equal(compile.status, 0, compile.error?.message || compile.stderr || compile.stdout);
  const result = cp.spawnSync(executable, [], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  assert.match(result.stdout, /Google Drive safety scenarios passed/);
});

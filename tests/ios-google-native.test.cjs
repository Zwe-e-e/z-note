'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const native = path.resolve(__dirname, '../ios/ZNote');
const source = name => fs.readFileSync(path.join(native, name), 'utf8');

test('iOS registers only the Google callback and exposes Google Drive plus local operations', () => {
  const plist = source('Info.plist');
  const [, id] = plist.match(/<key>GIDClientID<\/key>\s*<string>([^<]+)<\/string>/);
  assert.match(id, /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/);
  const callbacks = [...plist.matchAll(/<key>CFBundleURLSchemes<\/key>\s*<array>(.*?)<\/array>/gs)]
    .flatMap(([, row]) => [...row.matchAll(/<string>(.*?)<\/string>/g)].map(match => match[1]));
  assert.deepEqual(callbacks, [id.split('.').reverse().join('.')]);
  assert.doesNotMatch(plist, /OneDrive|Microsoft/i);
  const project = source('../ZNote.xcodeproj/project.pbxproj');
  assert.doesNotMatch(project, /OneDrive|Microsoft/i);
  for (const filename of ['GoogleDriveClient.swift', 'GoogleDriveSafety.swift', 'GoogleFolderSafety.swift', 'BoundedDriveHTTP.swift']) {
    assert.ok(project.includes(filename + ' in Sources'));
    assert.ok(project.includes('path = ' + filename + ';'));
  }
  const controller = source('ZNoteViewController.swift');
  assert.ok(controller.includes('google ?? GoogleDriveClient('));
  assert.ok(controller.includes('client.handle(method: method, args: args)'));
  assert.ok(controller.includes('google?.resetEditor()'));
  assert.ok(controller.includes('method.hasPrefix("google.")'));
  assert.ok(controller.includes('case "export.finish"'));
  assert.ok(controller.includes('configuration.websiteDataStore = .default()'));
  assert.doesNotMatch(controller + source('../web/ios.js'), /OneDrive|Microsoft|"drive\.|redirectURI|ios:\/\/auth/i);
  const swift = source('GoogleDriveClient.swift') + source('GoogleDriveSafety.swift');
  assert.deepEqual(swift.match(/https:\/\/www\.googleapis\.com\/auth\/[\w.-]+/g),
    ['https://www.googleapis.com/auth/drive.file', 'https://www.googleapis.com/auth/drive']);
  assert.ok(swift.includes('"scope": folderMode ? Safety.folderScope : Safety.scope'));
  assert.ok(swift.includes('folderMode ? "pc-folder-v1" : "account-v1"'));
  assert.ok(swift.includes('if folderMode { return try await handleFolder(method, args) }'));
  assert.doesNotMatch(swift, /client_secret|print\(|NSLog\(/);
});

test('iOS removes only the old, device-specific account record on upgrade', () => {
  const delegate = source('AppDelegate.swift');
  assert.match(delegate, /guard !legacyConnectionCleared, !clearingLegacyConnection else/);
  assert.match(delegate, /defer \{ self\.clearingLegacyConnection = false \}/);
  assert.match(delegate, /await Task\.detached\(priority: \.utility\) \{[\s\S]*?return SecItemDelete\(query as CFDictionary\)\s*\}\.value/);
  assert.match(delegate, /kSecClass as String: kSecClassGenericPassword/);
  assert.match(delegate, /kSecAttrService as String: "io\.github\.zweeee\.znote\.ios\.onedrive"/);
  assert.match(delegate, /kSecAttrAccount as String: "account-v1"/);
  assert.match(delegate, /kSecAttrSynchronizable as String: false/);
  assert.match(delegate, /SecItemDelete\(query as CFDictionary\)/);
  assert.match(delegate, /status == errSecSuccess \|\| status == errSecItemNotFound else \{ return \}/);
  assert.deepEqual([...delegate.matchAll(/removeObject\(forKey: "([^"]+)"\)/g)].map(m => m[1]).sort(),
    ['ZNote.OneDrive.clientID', 'ZNote.OneDrive.installationID']);
  assert.doesNotMatch(delegate, /removePersistentDomain|removeData\(|removeItem\(|SecItemCopyMatching|\.googledrive/);
  assert.ok(source('GoogleDriveClient.swift').includes('"io.github.zweeee.znote.ios.googledrive"'));
});

test('Google Drive still uses bounded responses and refuses credential redirects after provider removal', () => {
  const transport = source('BoundedDriveHTTP.swift');
  assert.match(transport, /final class BoundedDriveHTTP/);
  assert.match(transport, /willPerformHTTPRedirection[\s\S]*?completionHandler\(nil\)/);
  assert.match(transport, /chunk\.count <= limit - total/);
  assert.match(transport, /expectedContentLength > Int64\(limit\)/);
  assert.match(source('GoogleDriveClient.swift'), /current\.run\(request, limit: limit, outputFile: outputFile\)/);
  const project = source('../ZNote.xcodeproj/project.pbxproj');
  const phase = project.match(/isa = PBXSourcesBuildPhase;[^}]*?files = \(([^)]+)\)/)[1];
  const compiled = phase.split(',').map(id => {
    const file = project.match(new RegExp(id.trim() + ' /\\* (\\w+\\.swift) in Sources \\*/'));
    assert.ok(file, 'Unresolved build file ' + id);
    return file[1];
  });
  assert.deepEqual(compiled.sort(), fs.readdirSync(native).filter(name => name.endsWith('.swift')).sort());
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

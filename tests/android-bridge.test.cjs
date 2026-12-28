'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const read = relative => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');
const source = read('app/js/mobile.js');
const googleSource = read('app/js/google-drive.js');
const transport = { android: read('android/web/android.js'), ios: read('ios/web/ios.js') };

test('Android installs only the launcher and no longer accepts a Microsoft callback or bridge request', () => {
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  const host = read('android/app/src/main/java/io/github/zweeee/znote/MainActivity.java');
  assert.match(manifest, /android\.intent\.action\.MAIN/);
  assert.doesNotMatch(manifest, /android\.intent\.action\.VIEW|android:host="auth"|android\.intent\.category\.BROWSABLE/);
  assert.doesNotMatch(transport.android, /redirectURI|:\/\/auth/);
  assert.doesNotMatch(host, /OneDriveClient|acceptRedirect|["']drive\./);
  assert.match(host, /method\.startsWith\("google\."\)/);
  assert.match(host, /deleteSharedPreferences\("znote_onedrive"\)/);
  assert.match(host, /znote\.onedrive\.tokens\.v1/);
  assert.doesNotMatch(host, /deleteSharedPreferences\("znote_google"\)|deleteAllData\(/);
});

function makeHarness(platform, failMethod) {
  const calls = [], ZN = { util: {}, store: {} };
  const handle = { googleDrive: true, mobileHandle: true, platform, treeId: 'chosen-root',
    kind: 'directory', name: 'Test.znote.json' };
  const remote = { bytes: Buffer.from('{"format":"znote-drive-1","files":[]}'), revision: 1, staging: null };
  function stat() {
    return { id: handle.treeId, name: handle.name, appProperties: { znote: 'notebook1' },
      etag: '"v' + remote.revision + '"', version: String(remote.revision), size: remote.bytes.length };
  }
  function respond({ method, args }) {
    if (method === failMethod) throw new DOMException('Conflict', 'InvalidModificationError');
    switch (method) {
      case 'google.status': return { connected: true };
      case 'google.stat': return stat();
      case 'google.read':
        return { base64: remote.bytes.subarray(args.offset, args.offset + args.length).toString('base64') };
      case 'google.writeBegin':
        assert.equal(args.id, handle.treeId);
        assert.equal(args.etag, stat().etag);
        remote.staging = { size: args.size, parts: [], length: 0 };
        return { writeId: 'w1' };
      case 'google.writeChunk': {
        assert.equal(args.writeId, 'w1');
        assert.equal(args.offset, remote.staging.length);
        const bytes = Buffer.from(args.base64, 'base64');
        remote.staging.parts.push(bytes);
        remote.staging.length += bytes.length;
        return {};
      }
      case 'google.writeCommit':
        assert.equal(remote.staging.length, remote.staging.size);
        remote.bytes = Buffer.concat(remote.staging.parts);
        remote.revision++;
        remote.staging = null;
        return stat();
      case 'google.writeAbort': remote.staging = null; return {};
      case 'export.begin': return { writeId: 'export1' };
      case 'export.chunk': case 'export.abort': return {};
      case 'export.finish': throw new DOMException('Cancelled', 'AbortError');
      default: throw new Error('Unexpected native operation ' + method);
    }
  }
  const bridge = { postMessage(raw) {
    const message = JSON.parse(raw); calls.push(message);
    const send = response => nativeWindow.ZNoteMobileConfig.bridge.onmessage({
      data: JSON.stringify({ id: message.id, ...response })
    });
    Promise.resolve().then(() => respond(message)).then(result => send({ ok: true, result }),
      error => send({ ok: false, error: { name: error.name, message: error.message } }));
  } };
  const nativeWindow = platform === 'ios'
    ? { ZN, webkit: { messageHandlers: { ZNoteIOS: bridge } } } : { ZN, ZNoteAndroid: bridge };
  const context = vm.createContext({ window: nativeWindow, Blob, File, DOMException, Uint8Array, atob, btoa, setTimeout, clearTimeout });
  for (const code of [transport[platform], googleSource, source]) vm.runInContext(code, context);
  const folder = ZN.mobile.restoreHandle(handle);
  return { ZN, folder, calls, remote };
}

for (const platform of ['android', 'ios']) {
  const harness = fail => makeHarness(platform, fail);
  const check = (name, fn) => test(platform + ': ' + name, fn);
  check('stored Google Drive handles survive structured cloning and preserve identity', async () => {
    const { ZN, folder, calls } = harness();
    const copy = structuredClone(folder), restored = ZN.mobile.restoreHandle(copy);
    assert.equal(typeof copy.snapshot, 'undefined');
    assert.equal(await restored.isSameEntry(folder), true);
    assert.equal(await restored.isSameEntry({ ...copy, treeId: 'another-root' }), false);
    assert.equal(await restored.queryPermission(), 'granted');
    assert.deepEqual(calls.map(c => c.method), ['google.status']);
  });
  check('retired, unrecognized and cross-platform handles never access native storage', () => {
    const { ZN, folder, calls } = harness();
    for (const value of [
      { mobileHandle: true, platform, treeId: 'old-root', path: [], kind: 'directory', name: 'Z Note notebook' },
      { androidHandle: true, treeId: 'old-root', path: [], name: 'notebook', kind: 'directory' },
      { ...folder, platform: platform === 'ios' ? 'android' : 'ios' },
      { ...folder, treeId: '../other' },
      { kind: 'directory', name: 'Z Note notebook' }, null
    ]) assert.equal(ZN.mobile.restoreHandle(value), null);
    assert.deepEqual(calls, []);
  });
  check('local changes stay staged until explicit cloud commit', async () => {
    const { folder, calls, remote } = harness();
    await folder.snapshot();
    const dir = await folder.getDirectoryHandle('pages');
    const file = await dir.getFileHandle('abcd.json', { create: true });
    const writer = await file.createWritable();
    await writer.write(new Blob(['{"id":"abcd"}']));
    await writer.close();
    assert.equal(calls.some(c => c.method.startsWith('google.write')), false);
    assert.equal(remote.revision, 1);
    await folder.commit();
    assert.equal(remote.revision, 2);
    assert.equal(remote.staging, null);
  });
  check('chunked uploads and fresh downloads preserve picture bytes', async () => {
    const { ZN, folder, calls } = harness();
    const bytes = Buffer.alloc(400001);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
    await folder.snapshot();
    const dir = await folder.getDirectoryHandle('images');
    const file = await dir.getFileHandle('picture.png', { create: true });
    const writer = await file.createWritable();
    await writer.write(new Blob([bytes]));
    await writer.close();
    await folder.commit();
    const fresh = ZN.mobile.restoreHandle(structuredClone(folder));
    await fresh.snapshot();
    const images = await fresh.getDirectoryHandle('images');
    const downloaded = await (await images.getFileHandle('picture.png')).getFile();
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
    assert.equal(calls.filter(c => c.method === 'google.writeChunk').length, 3);
    assert.equal(calls.every(c => c.method.startsWith('google.')), true);
  });
  check('a Drive conflict discards staging without replaying or replacing the saved copy', async () => {
    const { folder, calls, remote } = harness('google.writeCommit');
    const original = Buffer.from(remote.bytes);
    await folder.snapshot();
    const dir = await folder.getDirectoryHandle('pages');
    const writer = await (await dir.getFileHandle('abcd.json', { create: true })).createWritable();
    await writer.write(new Blob(['{"id":"abcd"}']));
    await writer.close();
    await assert.rejects(folder.commit(), { name: 'InvalidModificationError' });
    assert.deepEqual(remote.bytes, original);
    assert.equal(remote.staging, null);
    assert.equal(calls.filter(c => c.method === 'google.writeCommit').length, 1);
    assert.equal(calls.at(-1).method, 'google.writeAbort');
  });
  check('invalid paths never reach native storage', async () => {
    const { folder, calls } = harness();
    await folder.snapshot();
    const dir = await folder.getDirectoryHandle('pages');
    const before = calls.length;
    for (const name of ['../notes', '.', '..', 'x/y', 'x\\y', '\u0000secret']) {
      await assert.rejects(dir.getFileHandle(name, { create: true }), /invalid/);
    }
    assert.equal(calls.length, before);
  });
  check('incomplete snapshots reject before publishing partial files', async () => {
    const { folder, remote } = harness();
    remote.bytes = Buffer.from('{"format":"znote-drive-1","files":[');
    await assert.rejects(folder.snapshot(), /incomplete/);
    await assert.rejects(folder.getDirectoryHandle('pages'), /incomplete/);
  });
  check('cancelled local backup save clears only the staged export', async () => {
    const { ZN, calls } = harness();
    await assert.rejects(ZN.mobile.saveFile(new Blob(['backup']), 'backup.json'), { name: 'AbortError' });
    assert.deepEqual(calls.map(c => c.method), ['export.begin', 'export.chunk', 'export.finish', 'export.abort']);
  });
}

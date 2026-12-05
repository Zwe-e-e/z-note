const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../app/js/mobile.js'), 'utf8');
const androidSource = fs.readFileSync(require('node:path').join(__dirname, '../android/web/android.js'), 'utf8');
const iosSource = fs.readFileSync(require('node:path').join(__dirname, '../ios/web/ios.js'), 'utf8');

function makeHarness(implementation, platform) {
  let nativeWindow;
  const calls = [], files = new Map(), sessions = new Map();
  const bridge = { postMessage(raw) {
    const message = JSON.parse(raw); calls.push(message);
    Promise.resolve().then(() => implementation ? implementation(message, files, sessions) : backend(message, files, sessions))
      .then(result => (platform === 'ios' ? nativeWindow.ZNoteIOS : bridge).onmessage({ data: JSON.stringify({ id: message.id, ok: true, result }) }),
        error => (platform === 'ios' ? nativeWindow.ZNoteIOS : bridge).onmessage({ data: JSON.stringify({ id: message.id, ok: false, error: { name: error.name, message: error.message } }) }));
  } };
  const ZN = { util: {}, store: {} };
  nativeWindow = platform === 'ios' ? { ZN, webkit: { messageHandlers: { ZNoteIOS: bridge } } } : { ZN, ZNoteAndroid: bridge };
  const context = vm.createContext({ window: nativeWindow, Blob, File, DOMException, Uint8Array, atob, btoa, setTimeout, clearTimeout });
  vm.runInContext(platform === 'ios' ? iosSource : androidSource, context);
  vm.runInContext(source, context);
  const folder = ZN.mobile.restoreHandle({ mobileHandle: true, platform, treeId: 'chosen-root', path: [], kind: 'directory', name: 'Z Note notebook', displayPath: 'OneDrive / Z Note notebook' });
  return { ZN, context, folder, calls, files, sessions };
}
function backend({ method, args }, files, sessions) {
  const key = (args.path || []).join('/');
  if (method === 'drive.status') return { connected: true };
  if (method === 'drive.stat') {
    if (!files.has(key)) throw new DOMException('Missing', 'NotFoundError');
    return { kind: 'file', name: args.path.at(-1), size: files.get(key).length };
  }
  if (method === 'drive.read') {
    const data = files.get(key), bytes = data.subarray(args.offset, args.offset + args.length);
    return { base64: bytes.toString('base64'), size: data.length, lastModified: 123456, nextOffset: args.offset + bytes.length, eof: args.offset + bytes.length === data.length, etag: 'v1' };
  }
  if (method === 'drive.writeBegin') { sessions.set('w1', { key, size: args.size, bytes: [] }); return { writeId: 'w1' }; }
  if (method === 'drive.writeChunk') {
    const session = sessions.get(args.writeId);
    assert.equal(args.offset, session.bytes.reduce((n, b) => n + b.length, 0));
    session.bytes.push(Buffer.from(args.base64, 'base64')); return {};
  }
  if (method === 'drive.writeCommit') {
    const session = sessions.get(args.writeId), bytes = Buffer.concat(session.bytes);
    assert.equal(bytes.length, session.size); files.set(session.key, bytes); sessions.delete(args.writeId); return {};
  }
  if (method === 'drive.writeAbort') { sessions.delete(args.writeId); return {}; }
  throw new Error('Unexpected operation ' + method);
}

for (const platform of ['android', 'ios']) {
const harness = implementation => makeHarness(implementation, platform);
const test = (name, fn) => require('node:test')(platform + ': ' + name, fn);

test('Mobile handles survive the IndexedDB structured-clone boundary and keep identity', async () => {
  const { ZN, folder } = harness();
  const copy = structuredClone(folder), restored = ZN.mobile.restoreHandle(copy);
  assert.equal(typeof copy.getFileHandle, 'undefined');
  assert.equal(typeof restored.getFileHandle, 'function');
  assert.equal(await restored.isSameEntry(folder), true);
  assert.equal(await restored.isSameEntry({ ...copy, treeId: 'another-root' }), false);
  assert.equal(ZN.mobile.restoreHandle({ kind: 'directory', name: 'Z Note notebook' }), null);
});
test('creating a file handle stages no remote writes before writable.close', async () => {
  const { folder, calls, files } = harness();
  const file = await folder.getFileHandle('abcd.json', { create: true });
  const writer = await file.createWritable(); await writer.write(new Blob(['notes']));
  assert.deepEqual(calls.map(c => c.method), ['drive.stat']); assert.equal(files.size, 0);
  await writer.close(); assert.equal(files.get('abcd.json').toString(), 'notes');
  await assert.rejects(writer.close(), { name: 'InvalidStateError' });
});
test('chunked Android writes and reads preserve binary pictures exactly', async () => {
  const { folder, files, calls } = harness();
  const bytes = Buffer.alloc(400001); for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  const file = await folder.getFileHandle('picture.png', { create: true });
  const writer = await file.createWritable(); await writer.write(new Blob([bytes])); await writer.close();
  const downloaded = await file.getFile();
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
  assert.equal(downloaded.lastModified, 123456);
  assert.equal(calls.filter(c => c.method === 'drive.writeChunk').length, 3);
  assert.deepEqual(files.get('picture.png'), bytes);
});
test('a OneDrive version conflict aborts the stage without replaying a write or deleting remote notes', async () => {
  const env = harness((message, files, sessions) => {
    if (message.method === 'drive.writeCommit') throw new DOMException('Changed on the PC', 'InvalidModificationError');
    return backend(message, files, sessions);
  });
  env.files.set('abcd.json', Buffer.from('original'));
  const file = await env.folder.getFileHandle('abcd.json', { create: true }), writer = await file.createWritable();
  await writer.write(new Blob(['new']));
  await assert.rejects(writer.close(), { name: 'InvalidModificationError' });
  assert.equal(env.files.get('abcd.json').toString(), 'original'); assert.equal(env.sessions.size, 0);
  assert.equal(env.calls.filter(c => c.method === 'drive.writeCommit').length, 1);
  assert.equal(env.calls.some(c => c.method === 'drive.remove'), false);
});
test('invalid child paths cannot reach native storage', async () => {
  const { folder, calls } = harness();
  for (const path of ['../notes', '.', '..', 'x/y', 'x\\y', '\u0000secret']) await assert.rejects(folder.getFileHandle(path, { create: true }), { name: 'TypeError' });
  assert.equal(calls.length, 0);
});
test('incomplete cloud file bytes reject instead of presenting a valid-looking partial notebook', async () => {
  const { folder } = harness(({ method }) => method === 'drive.stat' ? { kind: 'file', name: 'abcd.json' } :
    { base64: Buffer.from('partial').toString('base64'), size: 50, nextOffset: 7, eof: true });
  const file = await folder.getFileHandle('abcd.json');
  await assert.rejects(file.getFile(), /changed while/);
});
test('cancelled native backup save rejects and clears only the staged export', async () => {
  const { ZN, calls } = harness(({ method }) => {
    if (method === 'export.begin') return { writeId: 'export1' };
    if (method === 'export.finish') throw new DOMException('Cancelled', 'AbortError');
    return {};
  });
  await assert.rejects(ZN.mobile.saveFile(new Blob(['backup']), 'backup.json'), { name: 'AbortError' });
  assert.deepEqual(calls.map(c => c.method), ['export.begin', 'export.chunk', 'export.finish', 'export.abort']);
});


test('native platform handles cannot be reused across Android and iPhone', () => {
  const { ZN, folder } = harness();
  assert.equal(ZN.mobile.restoreHandle({ ...structuredClone(folder), platform: platform === 'ios' ? 'android' : 'ios' }), null);
  const legacy = { androidHandle: true, treeId: 'old-root', path: [], name: 'notebook', kind: 'directory' };
  const restored = ZN.mobile.restoreHandle(legacy);
  assert.equal(!!restored, platform === 'android');
  if (restored) assert.equal(restored.platform, 'android');
});
}

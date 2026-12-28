'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Real file adapter and sync queue. The synthetic native bridge never reaches
// the network, a real sign-in, browser storage or a personal notebook.
function harness() {
  const calls = [], prompts = [], dialogs = [], confirms = [], writes = [];
  const state = { configured: true, connected: false };
  const file = { id: 'file-1', version: 0, name: '' };
  const metadata = () => ({ id: file.id, version: String(file.version), etag: '"v' + file.version + '"',
    name: file.name, appProperties: { znote: 'notebook1' }, size: String(file.bytes.length) });
  let upload;
  async function request(method, args = {}) {
    calls.push(method);
    switch (method) {
      case 'google.status': return { ...state };
      case 'google.signIn':
        if (state.wait) state.authPending = true;
        else state.connected = true;
        return state;
      case 'google.cancelSignIn': state.authPending = false; return {};
      case 'google.list': return { files: file.version ? [metadata()] : [] };
      case 'google.stat':
        if (!file.version || args.id !== file.id) throw new DOMException('Unavailable', 'NotFoundError');
        return metadata();
      case 'google.read': return { base64: file.bytes.subarray(args.offset, args.offset + args.length).toString('base64') };
      case 'google.writeBegin':
        assert.ok(state.connected);
        if (file.version) {
          assert.equal(args.id, file.id);
          assert.equal(args.etag, metadata().etag);
        }
        writes.push(args);
        upload = { ...args, bytes: [] };
        return { writeId: 'upload1' };
      case 'google.writeChunk': upload.bytes.push(Buffer.from(args.base64, 'base64')); return {};
      case 'google.writeCommit':
        file.bytes = Buffer.concat(upload.bytes);
        assert.equal(file.bytes.length, upload.size);
        file.name = upload.name;
        file.version++;
        if (state.loseReply) throw new Error('Reply lost');
        return metadata();
      case 'google.writeAbort': upload = null; return {};
      default: assert.fail(method);
    }
  }
  const pages = new Map([
    ['book1', { id: 'book1', type: 'notebook', title: 'Travel', mod: 10 }],
    ['bill1', { id: 'bill1', type: 'budget', parentId: 'book1', mod: 20,
      content: { expenses: [{ id: 'item1', attachments: ['receipt1'] }] } }],
    ['note1', { id: 'note1', type: 'note', parentId: 'book1', trashed: 15, mod: 30,
      content: { blocks: [{ id: 'block1', t: 'image', src: 'photo1' }] } }]
  ]);
  const blobs = [
    { id: 'receipt1', kind: 'attachment', mime: 'application/pdf', mod: 35,
      blob: new Blob(['%PDF-1.4\nReceipt'], { type: 'application/pdf' }) },
    { id: 'photo1', kind: 'image', mime: 'image/png', mod: 40,
      blob: new Blob([Buffer.alloc(196609, 42)], { type: 'image/png' }) }
  ];
  const ZN = {
    store: {
      pages, settings: { tomb: {} }, get: id => pages.get(id), isDirty: () => false, imageRevision: () => 0,
      async checkpoint() {}, emit() {}, saveSettings() {}, async applySyncSnapshot() {}
    },
    db: { async all() { return blobs; }, async put(_, value) { state.location = structuredClone(value); } },
    budget: { attachmentIds: page => page.content.expenses[0].attachments },
    util: { h: (_, props) => ({ ...props }), debounce: () => Object.assign(() => {}, { cancel() {} }) },
    ui: {
      toast() {},
      modal(options) {
        const dialog = { close: () => options.onClose(), options };
        dialogs.push(dialog);
        return dialog;
      },
      async prompt(title, value, options) {
        prompts.push({ title, value, ...options });
        if (state.onPrompt) state.onPrompt();
        return 'name' in state ? state.name : value;
      },
      async confirm(message) { confirms.push(message); return true; }
    }
  };
  const ctx = vm.createContext({ ZN, Blob, File, DOMException, setTimeout, clearTimeout,
    addEventListener() {}, removeEventListener() {}, console: { error() {}, warn() {} },
    document: { addEventListener() {}, removeEventListener() {}, getElementById() {} } });
  ctx.window = ctx;
  for (const file of ['sync.js', 'google-drive.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/js', file), 'utf8'), ctx, { filename: file });
  }
  const adapter = platform => ZN.createGoogleDrive({
    platform, request, CHUNK: platform === 'windows' ? 32768 : 196608, MAX_FILE: 104857600,
    bytes64: bytes => Buffer.from(bytes).toString('base64'), from64: text => new Uint8Array(Buffer.from(text, 'base64'))
  });
  const drive = ZN.desktopDrive = adapter('windows');
  return { drive, adapter, sync: ZN.sync, state, file, pages, blobs, calls, prompts, dialogs, confirms, writes };
}

test('one save starts limited Google sign-in automatically and saves all local data in an iPhone-readable file', async () => {
  const h = harness(), progress = [];
  h.sync.dir = { kind: 'directory', name: 'Local' };
  const first = h.drive.save(msg => progress.push(msg));
  assert.equal(h.drive.save(), first, 'two clicks share the same operation');
  assert.equal(await first, true);
  assert.equal(h.calls.filter(c => c === 'google.signIn').length, 1);
  assert.equal(h.calls.some(c => c.startsWith('google.folder.')), false);
  assert.equal(h.prompts.length, 1);
  assert.equal(h.confirms.length, 0);
  assert.equal(h.prompts[0].ok, 'Save');
  assert.match(h.prompts[0].message, /all notebooks.*photos, receipts and trash.*stops sync/);
  assert.equal(h.file.name, 'Z Note notebook.znote.json');
  assert.equal(h.state.location.handle.treeId, h.file.id);
  assert.equal(h.writes.length, 1);
  assert.ok(progress.some(m => m.includes('Saving')));
  const ios = h.adapter('ios');
  const file = ios.restore({ ...h.state.location.handle, platform: 'ios' });
  await file.snapshot();
  const get = async (folder, name) => (await (await file.getDirectoryHandle(folder)).getFileHandle(name)).getFile();
  for (const page of h.pages.values()) assert.deepEqual(JSON.parse(await (await get('pages', page.id + '.json')).text()), page);
  for (const [n, name] of ['receipt1.pdf', 'photo1.png'].entries()) {
    assert.deepEqual(Buffer.from(await (await get('images', name)).arrayBuffer()), Buffer.from(await h.blobs[n].blob.arrayBuffer()));
  }
  assert.equal(ios.save, undefined);
});

test('subsequent saves update the linked Drive ID and never create another file or repeat the prompt', async () => {
  const h = harness();
  h.state.name = 'Trip.znote.json';
  await h.drive.save();
  assert.equal(h.file.name, 'Trip.znote.json');
  h.pages.get('book1').mod++;
  h.pages.get('book1').title = 'Edited on PC';
  h.calls.length = 0;
  assert.equal(await h.drive.save(), true);
  assert.equal(h.writes.length, 2);
  assert.equal(h.writes[1].id, h.file.id);
  assert.equal(h.calls.includes('google.list'), false);
  assert.equal(h.prompts.length, 1);
  h.state.connected = false;
  h.sync.state = 'locked';
  assert.equal(await h.drive.save(), true);
  assert.match(h.confirms.at(-1), /Resume syncing/);
  h.file.id = 'different-file';
  await assert.rejects(h.drive.save(), /original account/);
  assert.equal(h.sync.dir.treeId, 'file-1');
  assert.equal(h.writes.length, 2);
});

test('a lost create reply and a retry with the same name cannot duplicate or overwrite a notebook', async () => {
  const h = harness();
  h.state.loseReply = true;
  h.state.name = 'Trip';
  await assert.rejects(h.drive.save(), /Reply lost.*Check My Drive/);
  assert.equal(h.sync.dir, null);
  h.state.name = 'TRIP';
  await assert.rejects(h.drive.save(), /already exists.*different name/);
  assert.equal(h.writes.length, 1);
  assert.equal(h.pages.get('book1').title, 'Travel');
});

test('cancelling Google or the save confirmation leaves the source and all data unchanged', async () => {
  const h = harness(), source = h.sync.dir = { googleFolder: true, name: 'Z Note notebook' };
  h.state.wait = true;
  const pending = h.drive.save();
  await new Promise(resolve => setImmediate(resolve));
  h.dialogs.at(-1).close();
  assert.equal(await pending, false);
  assert.ok(h.calls.includes('google.cancelSignIn'));
  h.state.wait = false;
  h.state.name = null;
  assert.equal(await h.drive.save(), false);
  assert.equal(h.sync.dir, source);
  assert.equal(h.writes.length, 0);
});

test('configuration failures, unsafe names and source changes fail before a write', async () => {
  const h = harness();
  h.state.configured = false;
  await assert.rejects(h.drive.save(), /Z Note.exe/);
  assert.equal(h.dialogs.length + h.confirms.length, 0);
  assert.deepEqual(h.calls, ['google.status']);
  h.state.configured = true;
  h.state.name = '../file';
  await assert.rejects(h.drive.save(), /slashes/);
  h.state.name = 'Travel';
  h.state.onPrompt = () => { h.sync.dir = { kind: 'directory', name: 'Other folder' }; };
  await assert.rejects(h.drive.save(), /source folder changed/);
  assert.equal(h.sync.dir.name, 'Other folder');
  assert.equal(h.writes.length, 0);
});

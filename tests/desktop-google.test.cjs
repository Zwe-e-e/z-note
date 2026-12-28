'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const settle = () => new Promise(resolve => setImmediate(resolve));
const treeId = 'folder-12', displayPath = 'Google Drive / My Drive / Z Note notebook';
const saved = { googleFolder: true, platform: 'windows', kind: 'directory', name: 'Z Note notebook', treeId };

// Exercise the Windows and iPhone adapters against one synthetic Drive folder.
// No host, network, credentials, directory picker or user notebook is involved.
function cloud() {
  const files = { pages: new Map(), images: new Map(), deleted: new Map() };
  const state = { folderConfigured: true, folderConnected: true, folderTreeId: '' };
  const calls = [], writes = [];
  let serial = 0, pending, scanId;
  function put(section, name, data) {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
    const meta = { id: name.replace('.', '-'), name, size: bytes.length, version: String(++serial),
      modifiedTime: '2026-06-01T10:00:00Z' };
    files[section].set(name, { meta, bytes });
    return meta;
  }
  put('pages', 'book1.json', { id: 'book1', type: 'notebook', title: 'Travel', mod: 10 });
  put('pages', 'note1.json', { id: 'note1', type: 'note', parentId: 'book1', title: 'Train', mod: 20,
    content: { blocks: [{ id: 'item1', t: 'image', src: 'photo1' }] } });
  put('images', 'photo1.png', Buffer.alloc(32769, 42));
  put('images', 'photo1.json', { id: 'photo1', file: 'photo1.png', mime: 'image/png', size: 32769, created: 1, mod: 20 });
  async function request(method, args = {}) {
    calls.push(method);
    if (args.treeId) assert.equal(args.treeId, treeId);
    if (args.scanId) assert.equal(args.scanId, scanId);
    switch (method) {
      case 'google.status': return { ...state };
      case 'google.folder.configure': state.folderConfigured = true; return {};
      case 'google.folder.signIn': state.folderConnected = true; return {};
      case 'google.folder.cancelSignIn': return {};
      case 'google.signOut': state.folderConnected = false; state.folderTreeId = ''; return {};
      case 'google.folder.find': return { treeId: state.found || treeId };
      case 'google.folder.select': state.folderTreeId = args.treeId; return {};
      case 'google.folder.scan': {
        if (state.offline) throw new DOMException('Offline', 'NetworkError');
        const scan = { scanId: scanId = 'scan-' + ++serial };
        for (const [dir, items] of Object.entries(files)) scan[dir] = Array.from(items.values(), x => x.meta);
        return scan;
      }
      case 'google.folder.validate': return { valid: true };
      case 'google.folder.read':
        return { base64: files[args.section].get(args.name).bytes.subarray(args.offset, args.offset + args.length).toString('base64') };
      case 'google.folder.writeBegin': pending = { ...args, bytes: Buffer.alloc(0) }; return { writeId: 'w1' };
      case 'google.folder.writeChunk':
        assert.equal(pending.bytes.length, args.offset);
        pending.bytes = Buffer.concat([pending.bytes, Buffer.from(args.base64, 'base64')]);
        return {};
      case 'google.folder.writeCommit':
        assert.equal(pending.size, pending.bytes.length);
        writes.push(pending.name);
        return put(pending.section, pending.name, pending.bytes);
      case 'google.folder.trash': files[args.section].delete(args.name); return {};
      case 'google.folder.writeAbort': pending = null; return {};
      default: assert.fail(method);
    }
  }
  return { files, calls, writes, request, state };
}

function h(selector, props, ...children) {
  if (props == null || typeof props !== 'object' || props.selector || Array.isArray(props)) { children.unshift(props); props = {}; }
  return { selector, ...props, children: children.flat().filter(Boolean), isConnected: true,
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    addEventListener() {}, setAttribute() {}, focus() {},
    get textContent() { return this.text ?? this.children.map(x => x.textContent ?? x).join(''); },
    set textContent(value) { this.text = value; },
    querySelectorAll(tag) { return this.children.filter(x => x.selector?.startsWith(tag)); },
    querySelector(tag) { return this.children.find(x => x.selector?.includes(tag)); }
  };
}
function button(node, label) {
  if (node.selector?.startsWith('button') && node.textContent === label) return node;
  return (node.children || []).map(child => button(child, label)).find(Boolean);
}
function storage(handle) {
  const data = { meta: new Map(), pages: new Map(), blobs: new Map() };
  if (handle) data.meta.set('syncLocation', { handle, direct: true });
  return data;
}
async function app(remote, data = storage(), platform = 'windows') {
  const dialogs = [], prompts = [], messages = [];
  const db = {
    async get(store, key) { return structuredClone(data[store].get(key)); },
    async all(store) { return [...data[store].values()].map(x => structuredClone(x)); },
    async put(store, value, key) { data[store].set(key ?? value.id, structuredClone(value)); },
    async batch(store, rows, deleted) {
      for (const id of deleted) data[store].delete(id);
      for (const row of rows) await db.put(store, row);
    },
    async syncBatch(batch) {
      if (batch.replace) { data.pages.clear(); data.blobs.clear(); }
      await db.batch('pages', batch.pages, batch.deletedPages);
      await db.batch('blobs', batch.images, batch.deletedImages);
      if (batch.settings) await db.put('meta', batch.settings, 'settings');
    }
  };
  const ZN = { db, icon: () => h('svg'), go() {},
    util: { h, uid: () => 'mockid', clear: el => el.replaceChildren(), cleanHTML: String, ago: () => 'just now',
      debounce: () => Object.assign(() => {}, { cancel() {} }) },
    ui: { toast: message => messages.push(message), confirm: async message => { prompts.push(message); return true; },
      modal(options) {
        const el = h('div.modal', {}, h('h2.modal-title', options.title), options.body);
        const dialog = { el, options, close() { el.isConnected = false; options.onClose?.(); } };
        dialogs.push(dialog);
        if (options.title === 'Combine with Google Drive?') {
          prompts.push(el.textContent);
          if (!ZN.holdMerge) queueMicrotask(() => options.buttons.find(b => b.label === 'Combine both').onClick());
        }
        return dialog;
      } }
  };
  const context = { ZN, Blob, File, DOMException, navigator: {}, addEventListener() {}, removeEventListener() {},
    setInterval() {}, setTimeout() {}, clearTimeout() {}, console: { error() {}, warn() {} },
    document: { getElementById() {}, addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [] } };
  context.window = context;
  for (const name of ['store', 'sync', 'source-folder', 'setup', 'settings', 'google-drive']) {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/js/' + name + '.js'), 'utf8'), context, { filename: name + '.js' });
  }
  const drive = remote && ZN.createGoogleDrive({ platform, request: remote.request, CHUNK: 32768, MAX_FILE: 104857600,
    bytes64: bytes => Buffer.from(bytes).toString('base64'), from64: text => new Uint8Array(Buffer.from(text, 'base64')) });
  if (platform === 'windows') ZN.desktopDrive = drive;
  else ZN.mobile = { platform, restoreHandle: drive.restore };
  await ZN.store.init();
  await ZN.sync.init();
  await ZN.sync.idle();
  await ZN.sourceFolder.init();
  return { ZN, drive, data, dialogs, prompts, messages, ...ZN };
}

test('Windows and iPhone round-trip the same Drive folder, including chunked photos, and resume after restart', async () => {
  const remote = cloud(), pc = await app(remote);
  assert.equal(await pc.drive.openFolder(() => {}), true);
  assert.equal(pc.sourceFolder.info().notebookPath, displayPath);
  assert.equal(pc.data.meta.get('syncLocation').handle.platform, 'windows');
  assert.equal((await pc.store.getBlob('photo1')).blob.size, 32769);
  assert.match(pc.sourceFolder.syncInstructions(), /Open PC folder in Google Drive/);
  await assert.rejects(pc.sourceFolder.setPath('C:\\Test'), /fixed location/);
  pc.store.update('note1', { title: 'Windows edit' });
  assert.equal(await pc.sync.now(), true);
  assert.deepEqual(remote.writes, ['note1.json']);
  const phone = await app(remote, storage({ ...saved, platform: 'ios' }), 'ios');
  assert.equal(phone.store.get('note1').title, 'Windows edit');
  phone.store.update('note1', { title: 'iPhone edit' });
  phone.store.get('note1').mod = pc.store.get('note1').mod + 10;
  assert.equal(await phone.sync.now(), true);
  remote.calls.length = 0;
  const reopened = await app(remote, pc.data);
  assert.equal(reopened.store.get('note1').title, 'iPhone edit');
  assert.equal(reopened.sync.state, 'ready');
  assert.equal(reopened.sync.direct, true);
  assert.equal(remote.calls.includes('google.folder.select'), false);
  assert.equal(reopened.prompts.length, 0);
  assert.doesNotMatch(reopened.sync.pane().textContent, /OneDrive|Folder on this PC/);
});

test('folder switches require disclosure and consent, and sign-out preserves a local source', async () => {
  const remote = cloud(), local = { name: 'Notes', kind: 'directory' }, pc = await app(remote);
  pc.sync.dir = local;
  pc.data.meta.set('syncLocation', { handle: local });
  pc.store.create({ type: 'notebook', title: 'Private' });
  pc.ZN.holdMerge = true;
  pc.sourceFolder.open();
  const panel = pc.dialogs.at(-1).el;
  assert.ok(button(pc.sync.pane(), 'Connect Google Drive'));
  const opening = button(panel, 'Connect Google Drive').onclick();
  await settle();
  assert.match(pc.prompts[0], /backup.*switches your sync location/i);
  assert.match(pc.prompts[1], /all notebooks on this PC.*receipts and trash/);
  const merge = pc.dialogs.at(-1);
  let backup;
  pc.util.ymd = () => '2026-06-01';
  pc.util.download = async blob => { backup = JSON.parse(await blob.text()); };
  await button(merge.el, 'Download a backup first').onclick();
  assert.deepEqual(backup.pages.map(page => page.title), ['Private']);
  merge.close();
  await opening;
  assert.equal(pc.sync.dir, local);
  assert.equal(pc.store.get('note1'), undefined);
  assert.deepEqual(remote.writes, []);
  await button(panel, 'Sign out of Google Drive').onclick();
  assert.equal(remote.state.folderConnected, false);
  assert.equal(pc.sync.dir, local);
  assert.equal(pc.data.meta.get('syncLocation').handle, local);
});

test('a queued Drive selection or sign-out cannot supersede a later source choice', async () => {
  const remote = cloud(), pc = await app(remote);
  const original = pc.sync.dir = { name: 'First', kind: 'directory' };
  pc.ui.confirm = async () => { await pc.sync.unlink(); return true; };
  await assert.rejects(pc.drive.openFolder(() => {}), /source folder changed/);
  await assert.rejects(pc.sync.signOutGoogle(original), /source folder changed/);
  assert.equal(remote.calls.includes('google.folder.select'), false);
  assert.equal(remote.calls.includes('google.signOut'), false);
  assert.equal(pc.sync.dir, null);
});

test('setup configures a desktop client once, supports cancellation and signs out without deleting either copy', async () => {
  const remote = cloud();
  Object.assign(remote.state, { folderConfigured: false, folderConnected: false });
  const pc = await app(remote);
  await pc.setup.init();
  const connect = button(pc.dialogs.at(-1).el, 'Connect Google Drive');
  const first = connect.onclick(); await settle();
  const signIn = pc.dialogs.at(-1);
  assert.match(signIn.el.textContent, /all your Drive files/);
  assert.equal(signIn.options.buttons[0].label, 'Cancel');
  signIn.close(); await first;
  assert.ok(remote.calls.includes('google.folder.cancelSignIn'));
  assert.equal(pc.data.meta.has('setup'), false);
  const retry = connect.onclick(); await settle();
  await button(pc.dialogs.at(-1).el, 'Sign in with Google').onclick(); await retry;
  assert.equal(remote.calls.filter(x => x === 'google.folder.configure').length, 1);
  assert.equal(pc.sync.dir.treeId, treeId);
  assert.equal(pc.data.meta.get('setup').mode, 'folder');
  await pc.sync.signOutGoogle();
  assert.equal(pc.data.meta.get('syncLocation').handle, null);
  assert.equal(pc.store.get('note1').title, 'Train');
  assert.deepEqual(remote.writes, []);
});

test('missing host, invalid platform, and unselected or mismatched folder IDs cannot fall back or auto-upload', async () => {
  for (const mode of ['host', 'platform', 'tree', 'unselected']) {
    const remote = cloud(), data = storage(mode === 'platform' ? { ...saved, platform: 'ios' } : saved);
    data.meta.set('syncDir', { name: 'Stale source' });
    if (mode === 'tree') remote.state.folderTreeId = 'other-folder';
    const pc = await app(mode === 'host' ? null : remote, data);
    assert.equal(pc.sync.state, 'locked');
    assert.equal(pc.sync.dir.treeId, treeId);
    assert.equal(await pc.sync.run(), false);
    assert.equal(remote.calls.includes('google.folder.scan'), false);
    if (mode === 'host') assert.match(pc.sync.statusText(), /Z Note.exe/);
    if (mode === 'tree') {
      remote.state.found = 'other-folder';
      assert.equal(await pc.sync.now(), false);
      assert.equal(remote.calls.includes('google.folder.select'), false);
    }
  }
});

test('offline startup retains the selected folder and local notebook until a retry succeeds', async () => {
  const remote = cloud(), data = storage(saved);
  data.pages.set('book1', { id: 'book1', type: 'notebook', title: 'Local', mod: 5 });
  Object.assign(remote.state, { folderTreeId: treeId, offline: true });
  const pc = await app(remote, data);
  assert.equal(pc.sync.state, 'error');
  assert.match(pc.sync.statusText(), /Offline/);
  assert.equal(pc.store.get('book1').title, 'Local');
  assert.equal(pc.sync.dir.treeId, treeId);
  remote.state.offline = false;
  assert.equal(await pc.sync.now(), true);
  assert.equal(pc.store.get('book1').title, 'Travel');
});

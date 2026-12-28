'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const settle = () => new Promise(resolve => setImmediate(resolve));
const treeId = 'folder-12', displayPath = 'Google Drive / My Drive / Z Note notebook';
const saved = { googleFolder: true, platform: 'windows', kind: 'directory', name: 'Z Note notebook', treeId };

// Exercise Windows and mobile adapters against a synthetic Drive folder and file.
// No host, network, credentials, directory picker or user notebook is involved.
function cloud() {
  const files = { pages: new Map(), images: new Map(), deleted: new Map() };
  const state = { configured: true, connected: true, folderConfigured: true, folderConnected: true, folderTreeId: '' };
  const file = { version: 0, id: 'drive-file-1', transport: [] };
  const metadata = () => ({ id: file.id, name: file.name, version: String(file.version),
    etag: '"file-' + file.version + '"', size: String(file.bytes.length), appProperties: { znote: 'notebook1' } });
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
      case 'google.folder.configure': state.configured = state.folderConfigured = true; return {};
      case 'google.folder.signIn': state.folderConnected = true; return {};
      case 'google.folder.cancelSignIn': return {};
      case 'google.signOut': state.connected = state.folderConnected = false; state.folderTreeId = ''; return {};
      case 'google.cancelSignIn': return {};
      case 'google.signIn': state.connected = true; return {};
      case 'google.list': return { files: file.version ? [metadata()] : [] };
      case 'google.stat':
        if (state.wrongAccount || args.id !== file.id || !file.version) throw new DOMException('Missing file', 'NotFoundError');
        return metadata();
      case 'google.read':
        assert.equal(args.etag, metadata().etag);
        assert.equal(args.id, file.id);
        file.transport.push(args.length);
        return { base64: file.bytes.subarray(args.offset, args.offset + args.length).toString('base64') };
      case 'google.writeBegin':
        assert.equal(state.connected, true);
        if (file.version) {
          assert.equal(args.id, file.id);
          assert.equal(args.etag, metadata().etag);
        }
        pending = { ...args, bytes: Buffer.alloc(0) };
        return { writeId: 'file-write' };
      case 'google.writeChunk': {
        const bytes = Buffer.from(args.base64, 'base64');
        file.transport.push(bytes.length);
        assert.equal(args.offset, pending.bytes.length);
        if (state.interrupt && args.offset) throw new Error('Connection interrupted');
        pending.bytes = Buffer.concat([pending.bytes, bytes]);
        return {};
      }
      case 'google.writeCommit':
        assert.equal(pending.bytes.length, pending.size);
        file.bytes = pending.bytes;
        file.name = pending.name;
        file.version++;
        pending = null;
        return metadata();
      case 'google.writeAbort': pending = null; return {};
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
  return { file, files, calls, writes, request, state };
}

function h(selector, props, ...children) {
  if (props == null || typeof props !== 'object' || props.selector || Array.isArray(props)) { children.unshift(props); props = {}; }
  return { selector, ...props, children: children.flat(Infinity).filter(Boolean), isConnected: true,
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
  if (!node) return;
  if (node.selector?.startsWith('button') && node.textContent === label) return node;
  return (node.children || []).map(child => button(child, label)).find(Boolean);
}
function checkActions(panel) {
  for (const label of ['Download backup', 'Restore from backup', 'Open from existing folder', 'Save to local folder', 'Save on Google Drive']) {
    assert.ok(button(panel, label), 'Missing notebook action: ' + label);
  }
  for (const label of ['Open PC folder in Google Drive', 'Open from Google Drive', 'Sign out of Google Drive']) {
    assert.equal(button(panel, label), undefined, label + ' belongs in the connection menu');
  }
  assert.equal(button(panel, 'Create in Google Drive'), undefined);
}
async function connectionAction(pc, anchor, label) {
  const previous = pc.menus.length;
  await pc.sourceFolder.connectionMenu(anchor);
  assert.equal(pc.menus.length, previous + 1);
  const menu = pc.menus.at(-1);
  assert.equal(menu.anchor, anchor);
  const action = menu.items.find(item => item?.label === label);
  assert.ok(action && !action.disabled, 'Unavailable connection action: ' + label);
  return action.onClick();
}
function storage(handle) {
  const data = { meta: new Map(), pages: new Map(), blobs: new Map() };
  if (handle) data.meta.set('syncLocation', { handle, direct: true });
  return data;
}
async function app(remote, data = storage(), platform = 'windows') {
  const dialogs = [], prompts = [], messages = [], menus = [];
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
    budget: { attachmentIds: p => p.content.expenses.flatMap(x => x.attachments || []), normalizeContent: c => c },
    util: { h, uid: () => 'mockid', clear: el => el.replaceChildren(), cleanHTML: String, ago: () => 'just now',
      debounce: () => Object.assign(() => {}, { cancel() {} }) },
    ui: { toast: message => messages.push(message), confirm: async message => { prompts.push(message); return true; }, prompt: async () => 'Travel',
      menu(anchor, items) { menus.push({ anchor, items }); },
      modal(options) {
        const el = h('div.modal', {}, h('h2.modal-title', options.title), options.body);
        const dialog = { el, options, close(value) { el.isConnected = false; options.onClose?.(value); } };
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
  if (platform === 'windows') context.showDirectoryPicker = async () => assert.fail('Unexpected local folder request');
  for (const name of ['store', 'sync', 'source-folder', 'setup', 'settings', 'google-drive']) {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/js/' + name + '.js'), 'utf8'), context, { filename: name + '.js' });
  }
  const drive = remote && ZN.createGoogleDrive({ platform, request: remote.request, CHUNK: platform === 'windows' ? 32768 : 196608, MAX_FILE: 104857600,
    bytes64: bytes => Buffer.from(bytes).toString('base64'), from64: text => new Uint8Array(Buffer.from(text, 'base64')) });
  if (platform === 'windows') ZN.desktopDrive = drive;
  else ZN.mobile = { platform, restoreHandle: drive.restore };
  await ZN.store.init();
  await ZN.sync.init();
  await ZN.sync.idle();
  await ZN.sourceFolder.init();
  return { ZN, drive, data, dialogs, prompts, messages, menus, ...ZN };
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
  checkActions(panel);
  checkActions(pc.sync.pane());
  const opening = connectionAction(pc, panel, 'Open PC folder in Google Drive');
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
  await connectionAction(pc, panel, 'Sign out of Google Drive');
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

test('connection menu configures a desktop client once, supports cancellation and signs out without deleting either copy', async () => {
  const remote = cloud();
  Object.assign(remote.state, { folderConfigured: false, folderConnected: false });
  const pc = await app(remote);
  await pc.setup.init();
  const setup = pc.dialogs.at(-1);
  checkActions(setup.el);
  const connect = () => connectionAction(pc, setup.el, 'Open PC folder in Google Drive');
  const first = connect(); await settle();
  const signIn = pc.dialogs.at(-1);
  assert.match(signIn.el.textContent, /all your Drive files/);
  assert.equal(signIn.options.buttons[0].label, 'Cancel');
  signIn.close(); await first;
  assert.ok(remote.calls.includes('google.folder.cancelSignIn'));
  assert.equal(pc.data.meta.has('setup'), false);
  const retry = connect(); await settle();
  await button(pc.dialogs.at(-1).el, 'Sign in with Google').onclick(); await retry;
  assert.equal(remote.calls.filter(x => x === 'google.folder.configure').length, 1);
  assert.equal(pc.sync.dir.treeId, treeId);
  assert.equal(pc.data.meta.has('setup'), false);
  setup.close();
  await settle();
  assert.equal(pc.data.meta.get('setup').mode, 'folder');
  await connectionAction(pc, pc.sync.pane(), 'Sign out of Google Drive');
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

const noProgress = () => {};
function illustrated() {
  const data = storage(), bytes = Buffer.alloc(196608 * 2 + 1, 0xab);
  bytes.write('%PDF-1.4');
  data.pages.set('book1', { id: 'book1', type: 'notebook', title: 'Trip', mod: 20 });
  data.pages.set('budget1', { id: 'budget1', type: 'budget', title: 'Hotels', parentId: 'book1', mod: 20,
    content: { expenses: [{ id: 'bill1', attachments: ['receipt1'] }] } });
  data.blobs.set('receipt1', { id: 'receipt1', kind: 'attachment', mime: 'application/pdf', created: 1, mod: 20,
    name: 'Hotel.pdf', blob: new Blob([bytes], { type: 'application/pdf' }) });
  return { data, bytes };
}
async function openFile(pc, file) {
  const opening = pc.drive.choose(false, noProgress);
  await settle();
  button(pc.dialogs.at(-1).el, file.name).onclick();
  return opening;
}

test('preconfigured setup uses limited Google sign-in without a client file or folder permission', async () => {
  const remote = cloud();
  remote.state.connected = remote.state.folderConnected = false;
  const pc = await app(remote, illustrated().data);
  await pc.setup.init();
  const panel = pc.dialogs.at(-1).el;
  checkActions(panel);
  checkActions(pc.sync.pane());
  // Exercise the file transport directly. The Save action also supports saving
  // to an existing location, which has its own dialog and tests.
  const first = assert.rejects(pc.drive.choose(true, noProgress), { name: 'AbortError' });
  await settle();
  const signIn = pc.dialogs.at(-1);
  assert.match(signIn.el.textContent, /limited access/i);
  assert.doesNotMatch(signIn.el.textContent, /JSON|all your Drive files/);
  assert.equal(remote.calls.includes('google.list'), false);
  assert.equal(remote.calls.includes('google.writeBegin'), false);
  signIn.close();
  await first;
  assert.ok(remote.calls.includes('google.cancelSignIn'));
  assert.equal(remote.file.version, 0);
  const next = pc.drive.choose(true, noProgress); await settle();
  await button(pc.dialogs.at(-1).el, 'Sign in with Google').onclick();
  assert.equal(await next, true);
  assert.equal(remote.calls.includes('google.signIn'), true);
  assert.equal(remote.calls.some(c => c.startsWith('google.folder.')), false);
  assert.equal(pc.sync.dir.googleDrive, true);
  assert.equal(pc.sourceFolder.info().notebookPath, 'Google Drive / Travel.znote.json');
  assert.match(pc.sourceFolder.syncInstructions(), /Open from Google Drive/);
  assert.doesNotMatch(pc.sourceFolder.syncInstructions(), /Open PC folder/);
  assert.match(pc.prompts.at(-1), /all notebooks on this PC.*receipts and trash/);
  assert.equal(remote.file.version, 1);
  await pc.sync.signOutGoogle();
  assert.equal(remote.state.connected, false);
  assert.equal(pc.sync.dir, null);
  assert.equal(pc.store.get('book1').title, 'Trip');
});

test('mobile and Windows exchange large padded receipt parts, with only 32 KiB native messages on Windows', async () => {
  const remote = cloud(), { data, bytes } = illustrated();
  const ios = await app(remote, data, 'ios');
  await ios.drive.choose(true, noProgress);
  assert.equal(Math.max(...remote.file.transport), 196608);
  remote.file.transport.length = 0;
  const pc = await app(remote);
  const opening = connectionAction(pc, pc.sync.pane(), 'Open from Google Drive');
  await settle();
  button(pc.dialogs.at(-1).el, remote.file.name).onclick();
  await opening;
  assert.equal(pc.messages.at(-1), 'Google Drive file connected.');
  assert.equal(pc.sync.dir.treeId, remote.file.id);
  assert.equal(Math.max(...remote.file.transport), 32768);
  assert.deepEqual(Buffer.from(await (await pc.store.getBlob('receipt1')).blob.arrayBuffer()), bytes);
  assert.equal(pc.store.get('budget1').content.expenses[0].attachments[0], 'receipt1');
  const bigger = Buffer.concat([bytes, Buffer.from('!')]);
  await pc.store.putBlobRecord({ ...pc.data.blobs.get('receipt1'), mod: 50, blob: new Blob([bigger], { type: 'application/pdf' }) });
  pc.store.update('book1', { title: 'From Windows' });
  remote.file.transport.length = 0;
  assert.equal(await pc.sync.now(), true);
  assert.equal(Math.max(...remote.file.transport), 32768);
  const parts = JSON.parse(remote.file.bytes).files.find(row => row[1] === 'receipt1.pdf')[3];
  assert.deepEqual(parts.map(chunk => chunk.length), [262144, 262144, 4]);
  assert.equal(parts.at(-1).endsWith('='), true);
  const android = await app(remote, storage(), 'android');
  assert.equal(await openFile(android, remote.file), true);
  assert.deepEqual(Buffer.from(await (await android.store.getBlob('receipt1')).blob.arrayBuffer()), bigger);
  assert.equal(android.store.get('book1').title, 'From Windows');
  android.store.update('book1', { title: 'Next revision' });
  android.store.get('book1').mod = pc.store.get('book1').mod + 10;
  assert.equal(await android.sync.now(), true);
  const reopened = await app(remote, pc.data);
  assert.equal(reopened.sync.dir.treeId, remote.file.id);
  assert.equal(reopened.store.get('book1').title, 'Next revision');
  assert.equal(reopened.prompts.length, 0);
});

test('switching from an existing PC folder warns before changing mode, cancellation or an interrupted upload preserves it', async () => {
  const remote = cloud(), pc = await app(remote);
  assert.equal(await pc.drive.openFolder(noProgress), true);
  const old = pc.sync.dir, confirm = pc.ui.confirm;
  let warning = '';
  pc.ui.confirm = async text => { warning = text; return false; };
  remote.calls.length = 0;
  assert.equal(await pc.drive.choose(true, noProgress), false);
  assert.match(warning, /stops sync with that folder/);
  assert.equal(pc.sync.dir, old);
  assert.deepEqual(remote.calls, []);
  pc.ui.confirm = confirm;
  remote.state.interrupt = true;
  await assert.rejects(pc.drive.choose(true, noProgress), /Connection interrupted/);
  assert.ok(remote.calls.includes('google.writeAbort'));
  assert.equal(pc.sync.dir, old);
  assert.equal(pc.data.meta.get('syncLocation').handle.treeId, old.treeId);
  assert.equal(remote.file.version, 0);
  remote.state.interrupt = false;
  assert.equal(await pc.drive.choose(true, noProgress), true);
  assert.equal(pc.sync.dir.googleDrive, true);
  assert.equal(await pc.drive.openFolder(noProgress), true);
  assert.equal(pc.sync.dir.googleFolder, true);
  await pc.sync.signOutGoogle();
  assert.equal(remote.state.connected, false);
  assert.equal(remote.state.folderConnected, false);
});

test('a missing saved file cannot silently substitute a same-name file, create a replacement or upload', async () => {
  const remote = cloud(), pc = await app(remote, illustrated().data);
  assert.equal(await pc.drive.choose(true, noProgress), true);
  const original = remote.file.id;
  remote.file.id = 'another-file';
  remote.calls.length = 0;
  const reopened = await app(remote, pc.data);
  assert.equal(reopened.sync.state, 'locked');
  assert.match(reopened.sync.statusText(), /original account/);
  assert.equal(await reopened.sync.now(), false);
  assert.equal(reopened.sync.dir.treeId, original);
  assert.equal(remote.calls.some(x => x.startsWith('google.write') || x === 'google.list'), false);
  assert.equal(reopened.store.get('book1').title, 'Trip');
  remote.file.id = original;
  remote.state.connected = false;
  const retry = reopened.sync.now(); await settle();
  await button(reopened.dialogs.at(-1).el, 'Sign in with Google').onclick();
  assert.equal(await retry, true);
  assert.match(reopened.prompts.at(-1), /Resume syncing all notebooks/);
});

test('a source switch during file choice prevents stale create or open from attaching', async () => {
  const remote = cloud(), pc = await app(remote, illustrated().data);
  const confirm = pc.ui.confirm;
  pc.ui.confirm = async () => { pc.sync.dir = { kind: 'directory', name: 'New location' }; return true; };
  await assert.rejects(pc.drive.choose(true, noProgress), /source folder changed/);
  assert.equal(remote.file.version, 0);
  assert.equal(pc.sync.dir.name, 'New location');
  pc.ui.confirm = confirm;
  await pc.drive.choose(true, noProgress);
  await pc.sync.unlink();
  const opening = pc.drive.choose(false, noProgress);
  await settle();
  pc.sync.dir = { kind: 'directory', name: 'Second location' };
  button(pc.dialogs.at(-1).el, remote.file.name).onclick();
  await assert.rejects(opening, /source folder changed/);
  assert.equal(pc.sync.dir.name, 'Second location');
});

test('a valid limited connection cannot authorize the optional full Drive folder', async () => {
  const remote = cloud();
  remote.state.folderConnected = false;
  const pc = await app(remote);
  pc.sourceFolder.open();
  const opening = connectionAction(pc, pc.dialogs.at(-1).el, 'Open PC folder in Google Drive');
  await settle();
  const dialog = pc.dialogs.at(-1);
  assert.match(dialog.el.textContent, /see, change and delete all your Drive files/);
  assert.equal(remote.calls.includes('google.folder.find'), false);
  await button(dialog.el, 'Sign in with Google').onclick();
  await opening;
  assert.equal(remote.calls.includes('google.folder.signIn'), true);
  assert.equal(remote.calls.includes('google.signIn'), false);
  assert.equal(remote.calls.includes('google.folder.configure'), false);
  assert.equal(pc.sync.dir.googleFolder, true);
});

test('cancelled file selection and a revision changed during review preserve the existing notebook', async () => {
  const remote = cloud(), origin = await app(remote, illustrated().data);
  await origin.drive.choose(true, noProgress);
  const pc = await app(remote);
  pc.store.create({ type: 'notebook', title: 'Local' });
  const selection = pc.drive.choose(false, noProgress);
  await settle();
  pc.dialogs.at(-1).close();
  assert.equal(await selection, false);
  pc.ZN.holdMerge = true;
  const opening = openFile(pc, remote.file);
  await settle(); await settle();
  const merge = pc.dialogs.at(-1);
  assert.equal(merge.options.title, 'Combine with Google Drive?');
  remote.file.version++;
  merge.options.buttons.find(b => b.label === 'Combine both').onClick();
  await assert.rejects(opening, /Another device changed/);
  assert.equal(pc.sync.dir, null);
  assert.equal(pc.data.meta.has('syncLocation'), false);
  assert.equal(pc.store.get('book1'), undefined);
  assert.equal(pc.store.get('mockid').title, 'Local');
});

test('short independently padded parts decode correctly while malformed parts cannot replace local data', async () => {
  const remote = cloud(), { data, bytes } = illustrated(), origin = await app(remote, data, 'ios');
  await origin.drive.choose(true, noProgress);
  const snapshot = JSON.parse(remote.file.bytes);
  const row = snapshot.files.find(entry => entry[1] === 'receipt1.pdf');
  row[3] = [];
  for (let i = 0; i < bytes.length; i += 32768) row[3].push(bytes.subarray(i, i + 32768).toString('base64'));
  remote.file.bytes = Buffer.from(JSON.stringify(snapshot));
  const pc = await app(remote);
  assert.equal(await openFile(pc, remote.file), true);
  assert.deepEqual(Buffer.from(await (await pc.store.getBlob('receipt1')).blob.arrayBuffer()), bytes);
  for (const malformed of ['A'.repeat(262148), 'bad=', 'abcdefg!', 'AQ']) {
    row[3][0] = malformed;
    remote.file.bytes = Buffer.from(JSON.stringify(snapshot));
    remote.file.version++;
    assert.equal(await pc.sync.now(), false);
    assert.match(pc.sync.lastError, /incomplete or invalid/);
    assert.deepEqual(Buffer.from(await (await pc.store.getBlob('receipt1')).blob.arrayBuffer()), bytes);
  }
});

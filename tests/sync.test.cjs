'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const settle = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

let clock = 100;
function notFound() { return Object.assign(new Error('Not found'), { name: 'NotFoundError' }); }
class FileHandle {
  constructor(name, data = '') { this.name = name; this.kind = 'file'; this.data = data; this.modified = ++clock; }
  async getFile() {
    if (this.readError) throw new Error('Downloading');
    const blob = this.data instanceof Blob ? this.data : new Blob([this.data]);
    return { lastModified: this.modified, size: blob.size, text: () => blob.text(), arrayBuffer: () => blob.arrayBuffer() };
  }
  async createWritable() {
    let next;
    return { write: async data => { next = data; }, close: async () => { this.data = next; this.modified = ++clock; } };
  }
}
class Dir {
  constructor(name) { this.name = name; this.kind = 'directory'; this.children = new Map(); this.permission = 'granted'; this.requests = 0; }
  async queryPermission() { return this.permission; }
  async requestPermission() { this.requests++; return this.permission; }
  async getDirectoryHandle(name, options = {}) {
    let item = this.children.get(name);
    if (!item && options.create) { item = new Dir(name); this.children.set(name, item); }
    if (!item) throw notFound();
    if (item.kind !== 'directory') throw new Error('Not a directory');
    return item;
  }
  async getFileHandle(name, options = {}) {
    let item = this.children.get(name);
    if (!item && options.create) { item = new FileHandle(name); this.children.set(name, item); }
    if (!item) throw notFound();
    if (item.kind !== 'file') throw new Error('Not a file');
    return item;
  }
  async *entries() {
    if (this.wait) await this.wait;
    yield* this.children.entries();
  }
  async removeEntry(name) { this.children.delete(name); }
  async isSameEntry(other) { return this === other; }
}
const page = (id, title, mod = 20000) => ({ id, type: 'note', title, created: mod, updated: mod, mod, content: { blocks: [] } });
async function notebook(parent, pages = []) {
  const root = await parent.getDirectoryHandle('Z Note notebook', { create: true });
  const pagesDir = await root.getDirectoryHandle('pages', { create: true });
  await root.getDirectoryHandle('images', { create: true });
  await root.getDirectoryHandle('deleted', { create: true });
  for (const p of pages) pagesDir.children.set(p.id + '.json', new FileHandle(p.id + '.json', JSON.stringify(p)));
  return root;
}
async function diskPage(root, id) { return JSON.parse(await (await (await (await root.getDirectoryHandle('pages')).getFileHandle(id + '.json')).getFile()).text()); }
async function picture(root, id, bytes, mod = 20000, options = {}) {
  const dir = await root.getDirectoryHandle('images');
  const file = id + '.png';
  const data = new Blob([bytes], { type: 'image/png' });
  const metadata = { id, file, mime: 'image/png', size: data.size, w: 20, h: 10, created: mod, mod, kind: 'image', name: 'Saved photo', ...options };
  dir.children.set(id + '.json', new FileHandle(id + '.json', JSON.stringify(metadata)));
  dir.children.set(file, new FileHandle(file, data));
  return dir;
}
function illustratedPages() {
  return [
    { ...page('book1', 'Saved notebook'), type: 'notebook', content: {} },
    { ...page('note1', 'Saved note'), parentId: 'book1', content: { blocks: [
      { id: 'text1', t: 'p', html: '<b>Existing text</b> with မြန်မာစာ and <i>formatting</i>' },
      { id: 'image1', t: 'image', src: 'photo1', cap: 'Original caption' }
    ] } },
    { ...page('board1', 'Saved board'), type: 'board', parentId: 'book1', content: { items: [
      { id: 'shape1', kind: 'text', text: '<b>Board text</b>', x: 30, y: 40, w: 100, h: 50 },
      { id: 'shape2', kind: 'image', src: 'photo1', x: 150, y: 40, w: 200, h: 100 }
    ], view: { x: 0, y: 0, k: 1 } } }
  ];
}

function harness(options = {}) {
  const pages = new Map((options.pages || []).map(p => [p.id, structuredClone(p)]));
  const images = new Map((options.images || []).map(image => [image.id, structuredClone(image)]));
  const meta = options.meta || new Map(), events = new Map(), timers = new Map();
  const messages = [], pickerCalls = [], prompts = [], mutations = [];
  const S = {
    pages, memoryOnly: false,
    settings: { tomb: {}, seedAt: options.seedAt || 0 },
    on(name, fn) { if (!events.has(name)) events.set(name, new Set()); events.get(name).add(fn); return () => events.get(name).delete(fn); },
    emit(name) { for (const fn of [...(events.get(name) || [])]) fn(); },
    async flush() {}, saveSettings() {}, get: id => pages.get(id), isDirty: () => false,
    imageRevision: () => options.imageRevision || 0,
    async applyRemote(puts, dels) { mutations.push('apply'); for (const id of dels) pages.delete(id); for (const p of puts) pages.set(p.id, p); },
    async applySyncSnapshot(snapshot) {
      if (options.failSnapshot) throw new Error('Notebook storage full');
      if (snapshot.imageRevision !== S.imageRevision()) throw new Error('Pictures changed while the folder was opening');
      const expectedPages = new Map(snapshot.expectedPages);
      const unchanged = id => snapshot.replace || JSON.stringify(pages.get(id)) === expectedPages.get(id);
      const changedPages = (snapshot.pages || []).filter(pg => unchanged(pg.id));
      const deletedPages = (snapshot.deletedPages || []).filter(unchanged);
      mutations.push(snapshot.replace ? 'replace' : 'apply');
      if (snapshot.replace) { pages.clear(); images.clear(); S.settings.seedAt = 0; }
      for (const id of snapshot.deletedImages || []) images.delete(id);
      for (const rec of snapshot.images || []) images.set(rec.id, rec);
      for (const id of deletedPages) pages.delete(id);
      for (const pg of changedPages) pages.set(pg.id, pg);
      const tomb = { ...snapshot.tomb };
      for (const key of Object.keys(S.settings.tomb)) {
        if (!snapshot.replace && (!snapshot.expectedTomb || S.settings.tomb[key] !== snapshot.expectedTomb[key])) {
          tomb[key] = Math.max(tomb[key] || 0, S.settings.tomb[key]);
        }
      }
      S.settings.tomb = tomb;
      if (options.onPublish) options.onPublish({ pages, images, snapshot });
    },
    async listBlobs() { return Array.from(images.values()); },
    async wipeLocal() { mutations.push('wipe'); pages.clear(); images.clear(); },
    async putBlobRecord(rec) { images.set(rec.id, rec); },
    async delBlob(id) { images.delete(id); }
  };
  function h(selector, props, ...children) {
    if (props == null) props = {};
    else if (typeof props !== 'object' || Array.isArray(props) || props.selector) { children.unshift(props); props = {}; }
    return { selector, ...props, isConnected: true, children,
      append(...xs) { this.children.push(...xs); }, replaceChildren(...xs) { this.children = xs; }, remove() {} };
  }
  const ZN = { store: S,
    db: {
      async get(store, key) { return meta.get(key); },
      async put(store, value, key) { if (options.failMeta) throw new Error('Storage full'); meta.set(key, value); },
      async all(store) { if (options.failImageRead) throw new Error('Images unavailable'); return Array.from(images.values()); }
    },
    settings: { normalizePage: value => structuredClone(value) },
    util: { h, clear(el) { el.replaceChildren(); return el; }, ago: () => 'just now', debounce(fn) {
      const d = () => timers.set(d, fn); d.cancel = () => timers.delete(d); return d;
    } },
    shell: { view: () => options.view || null }, icon: () => h('svg'), go() {},
    ui: { toast: text => messages.push(text), modal(o) {
      prompts.push(o);
      const modal = { close() { o.onClose(); } };
      queueMicrotask(() => {
        const b = o.buttons.find(x => x.label === (options.choice || 'Combine both'));
        if (b && b.onClick) b.onClick(); else modal.close();
      });
      return modal;
    } }
  };
  const context = { ZN, Blob, console: { error() {}, warn() {} }, setInterval() {}, setTimeout, clearTimeout,
    document: { visibilityState: 'visible', addEventListener() {}, getElementById() { return null; } },
    addEventListener() {},
    async showDirectoryPicker(pickerOptions) { pickerCalls.push(pickerOptions); return options.picked; }
  };
  context.window = context;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/js/sync.js'), 'utf8'), context);
  return { sync: ZN.sync, S, ZN, pages, images, meta, messages, pickerCalls, prompts, mutations, timers };
}

test('another PC opens the parent and pulls the notebook, replacing only untouched starter examples', async () => {
  const parent = new Dir('OneDrive notes');
  const root = await notebook(parent, [page('note1', 'Changed on PC one')]);
  const h = harness({ pages: [page('seed1', 'Starter', 1000)], seedAt: 1000, picked: parent });
  assert.equal(await h.sync.openExisting(), true);
  assert.equal(h.sync.direct, false);
  assert.equal(h.sync.dir, parent);
  assert.equal(h.pages.get('note1').title, 'Changed on PC one');
  assert.equal(h.pages.has('seed1'), false);
  assert.equal(h.prompts.length, 0);
  assert.equal(h.pickerCalls[0].mode, 'readwrite');
  assert.equal((await root.getDirectoryHandle('pages')).children.has('seed1.json'), false);
});

test('choosing Z Note notebook itself never creates a nested notebook', async () => {
  const parent = new Dir('Shared'), root = await notebook(parent, [page('note1', 'Shared note')]);
  const h = harness({ picked: root });
  assert.equal(await h.sync.openExisting(), true);
  assert.equal(h.sync.dir, root);
  assert.equal(h.sync.direct, true);
  assert.equal(root.children.has('Z Note notebook'), false);
  assert.equal(h.meta.get('syncLocation').handle, root);
  assert.equal(h.meta.get('syncLocation').direct, true);
});

test('two PCs pull and push later edits through the same notebook', async () => {
  const parent = new Dir('Shared'), root = await notebook(parent, [page('note1', 'Original')]);
  const first = harness(), second = harness();
  await first.sync.attach(parent, { existing: true });
  await second.sync.attach(root, { existing: true });
  first.pages.set('note1', page('note1', 'Edited on first PC', 30000));
  assert.equal(await first.sync.now(), true);
  assert.equal(await second.sync.now(), true);
  assert.equal(second.pages.get('note1').title, 'Edited on first PC');
  second.pages.set('note1', page('note1', 'Edited on second PC', 40000));
  await second.sync.now(); await first.sync.now();
  assert.equal(first.pages.get('note1').title, 'Edited on second PC');
  assert.equal((await diskPage(root, 'note1')).title, 'Edited on second PC');
});

test('an existing local notebook combines unique pages and never offers a destructive adoption', async () => {
  const parent = new Dir('Shared'); await notebook(parent, [page('remote1', 'Remote')]);
  const h = harness({ pages: [page('local1', 'Keep local')] });
  await h.sync.attach(parent, { existing: true });
  assert.equal(h.pages.size, 2);
  assert.equal(h.pages.get('local1').title, 'Keep local');
  assert.equal(h.mutations.includes('wipe'), false);
  assert.deepEqual(Array.from(h.prompts[0].buttons, b => b.label), ['Cancel', 'Combine both']);
});

test('canceling the merge preserves the previous folder connection and local pages', async () => {
  const old = new Dir('Old'), next = new Dir('Next');
  await notebook(old, [page('note1', 'Keep')]); await notebook(next, [page('note2', 'Remote')]);
  const h = harness({ choice: 'Cancel' });
  await h.sync.attach(old, { existing: true });
  assert.equal(await h.sync.attach(next, { existing: true }), false);
  assert.equal(h.sync.dir, old);
  assert.equal(h.meta.get('syncLocation').handle, old);
  assert.equal(h.pages.has('note2'), false);
});

test('wrong existing-folder selection writes no files or remembered connection', async () => {
  const unrelated = new Dir('Documents'), h = harness({ picked: unrelated });
  await assert.rejects(h.sync.openExisting(), /No complete Z Note notebook/);
  assert.equal(unrelated.children.size, 0);
  assert.equal(h.meta.size, 0);
  assert.equal(h.sync.dir, null);
});

function observeWrites(parent, options = {}) {
  const writes = [], visited = new WeakSet();
  function watch(dir, prefix) {
    if (visited.has(dir)) return;
    visited.add(dir);
    const getDirectory = dir.getDirectoryHandle.bind(dir), getFile = dir.getFileHandle.bind(dir);
    dir.getDirectoryHandle = async (...args) => {
      const child = await getDirectory(...args); watch(child, prefix + child.name + '/'); return child;
    };
    dir.getFileHandle = async (...args) => {
      const file = await getFile(...args);
      if (!file.observed) {
        file.observed = true;
        const createWritable = file.createWritable.bind(file);
        file.createWritable = async () => {
          const writer = await createWritable(), close = writer.close.bind(writer);
          writer.close = async () => {
            if (options.beforeClose) await options.beforeClose(prefix + file.name);
            if (options.fail && options.fail(prefix + file.name)) throw new Error('Upload interrupted');
            await close(); writes.push(prefix + file.name);
          };
          return writer;
        };
      }
      return file;
    };
  }
  watch(parent, '');
  return writes;
}

function phoneNotebook(photo = 'original-photo') {
  const pages = illustratedPages().concat({ ...page('budget1', 'Trip expenses'), type: 'budget',
    content: { expenses: [{ id: 'expense1', amount: 100, attachments: ['receipt1'] }] } });
  const images = [
    { id: 'photo1', blob: new Blob([photo], { type: 'image/png' }), mime: 'image/png', kind: 'image', created: 100, mod: 900 },
    { id: 'receipt1', blob: new Blob(['%PDF-synthetic-receipt'], { type: 'application/pdf' }), mime: 'application/pdf', kind: 'attachment', name: 'Hotel.pdf', created: 110, mod: 950 }
  ];
  return { pages, images };
}

test('phone-first creation uploads notes, photos, receipts and deletions, then another device opens and syncs it', async () => {
  const parent = new Dir('My phone notebook'), writes = observeWrites(parent);
  const { pages, images } = phoneNotebook();
  const phone = harness({ pages, images });
  phone.ZN.budget = { attachmentIds: p => p.content.expenses.flatMap(expense => expense.attachments || []) };
  phone.S.settings.tomb['p:deleted1'] = Date.now();
  const originalPages = JSON.stringify([...phone.pages]), originalTomb = { ...phone.S.settings.tomb };
  assert.equal(await phone.sync.createNotebook(parent), true);
  const root = await parent.getDirectoryHandle('Z Note notebook');
  assert.equal(phone.sync.dir, parent);
  assert.equal(phone.sync.direct, false);
  assert.equal(phone.sync.state, 'ready');
  assert.equal(phone.meta.get('syncLocation').handle, parent);
  assert.equal(JSON.stringify([...phone.pages]), originalPages);
  assert.deepEqual(phone.S.settings.tomb, originalTomb);
  assert.deepEqual(phone.mutations, [], 'initial upload never applies a remote snapshot to local data');
  assert.equal(phone.prompts.length, 0);
  assert.ok(writes.indexOf('Z Note notebook/images/receipt1.pdf') < writes.indexOf('Z Note notebook/pages/budget1.json'));
  assert.ok(writes.indexOf('Z Note notebook/images/photo1.json') < writes.indexOf('Z Note notebook/pages/note1.json'));
  assert.equal((await root.getDirectoryHandle('deleted')).children.size, 1);
  const photoMeta = JSON.parse(await (await (await (await root.getDirectoryHandle('images')).getFileHandle('photo1.json')).getFile()).text());
  assert.equal(photoMeta.mod, 900);

  const pc = harness();
  pc.ZN.budget = phone.ZN.budget;
  pc.S.attachmentInfo = async blob => ({ mime: blob.type, size: blob.size });
  await pc.sync.attach(parent, { existing: true });
  assert.equal(pc.pages.get('note1').content.blocks[0].html, pages[1].content.blocks[0].html);
  assert.equal(await pc.images.get('photo1').blob.text(), 'original-photo');
  assert.equal(await pc.images.get('receipt1').blob.text(), '%PDF-synthetic-receipt');
  assert.equal(pc.images.get('receipt1').name, 'Hotel.pdf');
  pc.pages.set('note1', { ...pc.pages.get('note1'), title: 'Edited on PC', mod: 40000 });
  assert.equal(await pc.sync.now(), true);
  phone.S.attachmentInfo = pc.S.attachmentInfo;
  assert.equal(await phone.sync.now(), true);
  assert.equal(phone.pages.get('note1').title, 'Edited on PC');
});

// Only the native Drive transport is simulated. Each phone has its own adapter,
// cache and sync engine. Uploads are private until their conditional commit.
function googleCloud() {
  const cloud = { version: 0, uploads: new Map(), reads: 0 };
  let serial = 0;
  const item = () => ({
    id: 'drive-file_1', name: cloud.name, appProperties: { znote: 'notebook1' },
    version: String(cloud.version), etag: '"revision-' + cloud.version + '"', size: String(cloud.bytes.length)
  });
  cloud.request = async (method, args = {}) => {
    const upload = cloud.uploads.get(args.writeId);
    switch (method) {
      case 'google.status': return { connected: true };
      case 'google.list': return { files: cloud.version ? [item()] : [] };
      case 'google.stat':
        assert.equal(args.id, item().id);
        return item();
      case 'google.read':
        assert.equal(args.id, item().id);
        assert.equal(args.etag, item().etag);
        cloud.reads++;
        return { base64: cloud.bytes.subarray(args.offset, args.offset + args.length).toString('base64') };
      case 'google.writeBegin': {
        const writeId = String(++serial);
        cloud.uploads.set(writeId, { ...args, bytes: Buffer.alloc(0) });
        return { writeId };
      }
      case 'google.writeChunk':
        assert.equal(args.offset, upload.bytes.length);
        if (cloud.interrupt && args.offset) throw new Error('Upload interrupted');
        upload.bytes = Buffer.concat([upload.bytes, Buffer.from(args.base64, 'base64')]);
        return {};
      case 'google.writeCommit':
        if (cloud.beforeCommit) await cloud.beforeCommit();
        assert.equal(upload.bytes.length, upload.size);
        if (cloud.version) {
          assert.equal(upload.id, item().id);
          if (upload.etag !== item().etag) throw new Error('Precondition failed (412)');
        }
        cloud.bytes = upload.bytes;
        cloud.name = upload.name;
        cloud.version++;
        cloud.uploads.delete(args.writeId);
        return item();
      case 'google.writeAbort':
        cloud.uploads.delete(args.writeId);
        return {};
      default: assert.fail('Unexpected native request ' + method);
    }
  };
  return cloud;
}

function googlePhone(cloud, platform, options) {
  const phone = harness(options), { ZN } = phone;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/js/google-drive.js'), 'utf8'),
    { window: { ZN }, Blob, File, DOMException });
  const drive = ZN.createGoogleDrive({
    request: cloud.request, platform, CHUNK: 196608, MAX_FILE: 100 * 1024 * 1024,
    bytes64: bytes => Buffer.from(bytes).toString('base64'),
    from64: text => Uint8Array.from(atob(text), c => c.charCodeAt(0))
  });
  ZN.mobile = { platform, restoreHandle: drive.restore };
  ZN.budget = { attachmentIds: p => p.content.expenses.flatMap(expense => expense.attachments || []) };
  phone.S.attachmentInfo = async blob => ({ mime: blob.type, size: blob.size });
  ZN.ui.prompt = async () => 'Travel';
  ZN.ui.confirm = async () => true;
  const modal = ZN.ui.modal;
  ZN.ui.modal = o => {
    if (o.title !== 'Open from Google Drive') return modal(o);
    queueMicrotask(() => o.body[1].children[0].onclick());
    return { close: o.onClose };
  };
  return { ...phone, choose: create => drive.choose(create, () => {}) };
}

test('Google Drive round-trips notes, boards, chunked photos, receipts and deletions across Android and iOS after restart', async () => {
  const cloud = googleCloud(), photo = Buffer.alloc(196609, 0xff);
  photo[photo.length - 1] = 0;
  const data = phoneNotebook(photo), android = googlePhone(cloud, 'android', data);
  const deleted = android.S.settings.tomb['p:gone1'] = Date.now();
  assert.equal(await android.choose(true), true);
  assert.equal(android.sync.direct, true);
  assert.equal(android.meta.get('syncLocation').handle.treeId, 'drive-file_1');
  assert.equal(cloud.name, 'Travel.znote.json');
  assert.deepEqual(android.mutations, []);
  const ios = googlePhone(cloud, 'ios');
  assert.equal(await ios.choose(false), true);
  assert.equal(cloud.version, 1, 'opening must not rewrite the shared file');
  assert.ok(cloud.reads > 1);
  assert.equal(ios.pages.get('note1').content.blocks[0].html, data.pages[1].content.blocks[0].html);
  assert.equal(ios.pages.get('board1').content.items[1].src, 'photo1');
  assert.deepEqual(Buffer.from(await ios.images.get('photo1').blob.arrayBuffer()), photo);
  assert.equal(ios.images.get('photo1').mod, 900);
  assert.equal(ios.pages.get('budget1').content.expenses[0].attachments[0], 'receipt1');
  assert.equal(ios.images.get('receipt1').name, 'Hotel.pdf');
  assert.equal(await ios.images.get('receipt1').blob.text(), '%PDF-synthetic-receipt');
  assert.equal(ios.S.settings.tomb['p:gone1'], deleted);

  ios.pages.set('note1', { ...ios.pages.get('note1'), title: 'iPhone edit', mod: 30000 });
  ios.pages.delete('board1');
  ios.S.settings.tomb['p:board1'] = Date.now();
  assert.equal(await ios.sync.now(), true);
  const reopened = googlePhone(cloud, 'android', { ...data, meta: structuredClone(android.meta) });
  await reopened.sync.init();
  await reopened.sync.idle();
  assert.equal(reopened.sync.state, 'ready');
  assert.equal(reopened.sync.dir.googleDrive, true);
  assert.equal(reopened.pages.get('note1').title, 'iPhone edit');
  assert.equal(reopened.pages.has('board1'), false);
  assert.equal(cloud.version, 2);
  reopened.pages.set('note2', page('note2', 'Android edit'));
  assert.equal(await reopened.sync.now(), true);
  assert.equal(await ios.sync.now(), true);
  assert.equal(ios.pages.get('note2').title, 'Android edit');
});

test('Google Drive aborts an interrupted upload without publishing partial data or remembering an incomplete creation', async () => {
  const cloud = googleCloud(), phone = googlePhone(cloud, 'ios', phoneNotebook(Buffer.alloc(200000)));
  cloud.interrupt = true;
  await assert.rejects(phone.choose(true), /Upload interrupted/);
  assert.equal(cloud.uploads.size, 0);
  assert.equal(cloud.version, 0);
  assert.equal(phone.meta.has('syncLocation'), false);
  assert.equal(phone.sync.dir, null);
  assert.equal(phone.pages.get('note1').title, 'Saved note');
  cloud.interrupt = false;
  assert.equal(await phone.choose(true), true);
  const original = cloud.bytes;
  phone.pages.set('note2', page('note2', 'Keep for retry'));
  cloud.interrupt = true;
  assert.equal(await phone.sync.now(), false);
  assert.match(phone.sync.lastError, /Upload interrupted/);
  assert.equal(cloud.uploads.size, 0);
  assert.equal(cloud.bytes, original);
  assert.equal(phone.pages.get('note2').title, 'Keep for retry');
  cloud.interrupt = false;
  assert.equal(await phone.sync.now(), true);
  const other = googlePhone(cloud, 'android');
  assert.equal(await other.choose(false), true);
  assert.equal(other.pages.get('note2').title, 'Keep for retry');
});

test('Google Drive rejects a stale commit and retries with the other phone’s newer revision intact', async () => {
  const cloud = googleCloud(), android = googlePhone(cloud, 'android', { pages: [page('note1', 'Original')] });
  const ios = googlePhone(cloud, 'ios');
  await android.choose(true);
  await ios.choose(false);
  android.pages.set('note1', page('note1', 'Earlier edit', 30000));
  android.pages.set('note2', page('note2', 'Only on Android'));
  ios.pages.set('note1', page('note1', 'Newest edit', 40000));
  cloud.beforeCommit = async () => {
    cloud.beforeCommit = null;
    assert.equal(await ios.sync.now(), true);
  };
  assert.equal(await android.sync.now(), false);
  assert.match(android.sync.lastError, /412/);
  assert.equal(cloud.version, 2);
  assert.equal(cloud.uploads.size, 0);
  assert.equal(await android.sync.now(), true);
  assert.equal(android.pages.get('note1').title, 'Newest edit');
  assert.equal(await ios.sync.now(), true);
  assert.equal(ios.pages.get('note1').title, 'Newest edit');
  assert.equal(ios.pages.get('note2').title, 'Only on Android');
});

test('Google Drive rejects truncated files and missing photo bytes before mutating local data or overwriting the cloud', async () => {
  const cloud = googleCloud(), android = googlePhone(cloud, 'android', phoneNotebook());
  await android.choose(true);
  const original = JSON.parse(cloud.bytes);
  original.files = original.files.filter(([, name]) => name !== 'photo1.png');
  android.pages.set('note2', page('note2', 'Unsynced'));
  for (const corrupt of ['{"format":', JSON.stringify(original)]) {
    cloud.bytes = Buffer.from(corrupt);
    const version = ++cloud.version;
    const ios = googlePhone(cloud, 'ios', { pages: [page('mine1', 'Keep me')] });
    await assert.rejects(ios.choose(false), /incomplete or invalid/);
    assert.equal(ios.sync.dir, null);
    assert.equal(ios.pages.get('mine1').title, 'Keep me');
    assert.deepEqual(ios.mutations, []);
    assert.equal(await android.sync.now(), false);
    assert.match(android.sync.lastError, /incomplete or invalid/);
    assert.deepEqual(android.mutations, []);
    assert.equal(android.pages.get('note2').title, 'Unsynced');
    assert.equal(await android.images.get('photo1').blob.text(), 'original-photo');
    assert.equal(cloud.version, version);
  }
});

test('creating a direct named notebook keeps starter notes and avoids nested notebook folders', async () => {
  const root = new Dir('Z Note notebook'), h = harness({ pages: [page('seed1', 'Starter', 1000)], seedAt: 1000 });
  assert.equal(await h.sync.createNotebook(root), true);
  assert.equal(h.sync.direct, true);
  assert.equal(root.children.has('Z Note notebook'), false);
  assert.equal((await diskPage(root, 'seed1')).title, 'Starter');
  assert.equal(h.pages.get('seed1').title, 'Starter');
  assert.deepEqual(h.mutations, []);
});

test('new creation refuses any nonempty folder and preserves the previous notebook connection', async () => {
  const old = new Dir('Old'); await notebook(old, [page('local1', 'Keep my note')]);
  const h = harness(); await h.sync.attach(old, { existing: true });
  const before = JSON.stringify([...h.pages]), publications = h.mutations.length;
  for (const target of [new Dir('Existing file'), new Dir('Existing notebook')]) {
    if (target.name === 'Existing file') target.children.set('important.txt', new FileHandle('important.txt', 'Keep this file'));
    else await notebook(target, [page('remote1', 'Keep remote')]);
    const writes = observeWrites(target);
    await assert.rejects(h.sync.createNotebook(target), /no longer empty/);
    assert.deepEqual(writes, []);
    assert.equal(h.sync.dir, old);
    assert.equal(h.meta.get('syncLocation').handle, old);
    assert.equal(JSON.stringify([...h.pages]), before);
    assert.equal(h.mutations.length, publications);
  }
});

test('denied or cancelled creation cannot change local data or the remembered connection', async () => {
  const target = new Dir('Denied'); target.permission = 'denied';
  const h = harness({ pages: [page('local1', 'Keep my note')] });
  await assert.rejects(h.sync.createNotebook(null), /Choose a new folder/);
  await assert.rejects(h.sync.createNotebook(target), /not allowed/);
  assert.equal(h.pages.get('local1').title, 'Keep my note');
  assert.equal(target.children.size, 0);
  assert.equal(h.meta.size, 0);
  assert.equal(h.sync.dir, null);
});

test('missing local assets fail before creating cloud files and retain existing deleted-image placeholders', async () => {
  const target = new Dir('New'), h = harness({ pages: illustratedPages() });
  await assert.rejects(h.sync.createNotebook(target), /picture or receipt.*missing/i);
  assert.equal(target.children.size, 0);
  assert.equal(h.meta.size, 0);
  assert.equal(h.pages.size, 3);
  h.S.settings.tomb['i:photo1'] = Date.now();
  assert.equal(await h.sync.createNotebook(target), true);
  assert.equal(h.pages.get('note1').content.blocks[1].src, 'photo1');
});

test('failed first upload leaves local data and the previous connection intact and permits a fresh retry', async () => {
  const old = new Dir('Old'); await notebook(old, [page('oldnote1', 'Old connection')]);
  const h = harness(); await h.sync.attach(old, { existing: true });
  for (const pg of illustratedPages()) h.pages.set(pg.id, pg);
  h.images.set('photo1', { id: 'photo1', blob: new Blob(['photo']), mime: 'image/png', kind: 'image', created: 100, mod: 900 });
  const beforePages = JSON.stringify([...h.pages]), beforeTomb = { ...h.S.settings.tomb }, beforeAt = h.sync.lastAt;
  const target = new Dir('Interrupted'); observeWrites(target, { fail: name => name.endsWith('photo1.json') });
  await assert.rejects(h.sync.createNotebook(target), /Upload interrupted/);
  assert.equal(JSON.stringify([...h.pages]), beforePages);
  assert.deepEqual(h.S.settings.tomb, beforeTomb);
  assert.equal(await h.images.get('photo1').blob.text(), 'photo');
  assert.equal(h.sync.dir, old);
  assert.equal(h.meta.get('syncLocation').handle, old);
  assert.equal(h.sync.lastAt, beforeAt);
  const partial = await target.getDirectoryHandle('Z Note notebook');
  assert.equal((await partial.getDirectoryHandle('images')).children.has('photo1.png'), true, 'partial upload is preserved for recovery');
  assert.equal((await partial.getDirectoryHandle('pages')).children.size, 0, 'no page refers to a partially uploaded asset');
  await assert.rejects(h.sync.createNotebook(target), /no longer empty/);
  const retry = new Dir('Fresh retry');
  assert.equal(await h.sync.createNotebook(retry), true);
  assert.equal(h.sync.dir, retry);
  assert.equal(JSON.stringify([...h.pages]), beforePages);
});

test('failed connection metadata save leaves a recoverable cloud copy without changing the previous connection', async () => {
  const old = new Dir('Old'); await notebook(old, [page('local1', 'Keep local')]);
  const options = {}, h = harness(options); await h.sync.attach(old, { existing: true });
  const before = JSON.stringify([...h.pages]), beforeAt = h.sync.lastAt;
  options.failMeta = true;
  const target = new Dir('New');
  await assert.rejects(h.sync.createNotebook(target), /Storage full/);
  assert.equal(h.sync.dir, old);
  assert.equal(h.meta.get('syncLocation').handle, old);
  assert.equal(h.sync.lastAt, beforeAt);
  assert.equal(JSON.stringify([...h.pages]), before);
  assert.equal((await diskPage(await target.getDirectoryHandle('Z Note notebook'), 'local1')).title, 'Keep local');
});

test('creation detects a file appearing after preflight instead of replacing it', async () => {
  const target = new Dir('Race'), h = harness({ pages: [page('local1', 'My note')] });
  const getDirectory = target.getDirectoryHandle.bind(target);
  target.getDirectoryHandle = async (...args) => {
    const root = await getDirectory(...args), getChild = root.getDirectoryHandle.bind(root);
    root.getDirectoryHandle = async (...childArgs) => {
      const child = await getChild(...childArgs);
      if (childArgs[0] === 'pages') child.children.set('local1.json', new FileHandle('local1.json', 'Other device data'));
      return child;
    };
    return root;
  };
  await assert.rejects(h.sync.createNotebook(target), /no longer empty/);
  const root = await getDirectory('Z Note notebook');
  assert.equal(await (await (await (await root.getDirectoryHandle('pages')).getFileHandle('local1.json')).getFile()).text(), 'Other device data');
  assert.equal(h.pages.get('local1').title, 'My note');
  assert.equal(h.sync.dir, null);
});

test('notes edited during initial creation remain local and upload on the next round', async () => {
  const gate = deferred(), target = new Dir('New');
  observeWrites(target, { beforeClose: () => gate.promise });
  const h = harness({ pages: [page('local1', 'Initial text')] });
  const creating = h.sync.createNotebook(target); await settle();
  assert.equal(h.meta.size, 0, 'no connection is stored while upload is pending');
  assert.equal(h.sync.dir, null);
  h.pages.set('local1', page('local1', 'Edited while uploading', 40000));
  gate.resolve(); await creating;
  const root = await target.getDirectoryHandle('Z Note notebook');
  assert.equal(h.pages.get('local1').title, 'Edited while uploading');
  assert.equal((await diskPage(root, 'local1')).title, 'Initial text');
  assert.equal(h.timers.size > 0, true, 'a follow-up sync is scheduled');
  assert.equal(await h.sync.now(), true);
  assert.equal((await diskPage(root, 'local1')).title, 'Edited while uploading');
});

test('creation waits for active sync and honours updater pause without writing new files', async () => {
  const old = new Dir('Old'), root = await notebook(old, [page('local1', 'Stored')]);
  const h = harness(); await h.sync.attach(old, { existing: true });
  const gate = deferred(); (await root.getDirectoryHandle('pages')).wait = gate.promise;
  const running = h.sync.run(); await settle();
  const target = new Dir('New'), creating = h.sync.createNotebook(target); await settle();
  assert.equal(target.children.size, 0);
  assert.equal(h.sync.dir, old);
  gate.resolve(); await running; await creating;
  assert.equal(h.sync.dir, target);
  await h.sync.pause();
  const pausedTarget = new Dir('Paused');
  await assert.rejects(h.sync.createNotebook(pausedTarget), /update is in progress/);
  assert.equal(pausedTarget.children.size, 0);
  assert.equal(h.sync.dir, target);
  h.sync.resume();
});

test('denied folder access preserves the previous connection', async () => {
  const parent = new Dir('Shared'), denied = new Dir('Denied');
  await notebook(parent, [page('note1', 'Keep')]);
  const h = harness(); await h.sync.attach(parent, { existing: true });
  denied.permission = 'denied';
  await assert.rejects(h.sync.attach(denied), /not allowed/);
  assert.equal(h.sync.dir, parent);
  assert.equal(h.meta.get('syncLocation').handle, parent);
  assert.equal(denied.children.size, 0);
});

test('metadata failure happens before any starter reset or new folder writes', async () => {
  const selected = new Dir('New'), h = harness({ failMeta: true, pages: [page('seed1', 'Starter', 1000)], seedAt: 1000 });
  await assert.rejects(h.sync.attach(selected), /Storage full/);
  assert.equal(h.pages.has('seed1'), true);
  assert.equal(selected.children.size, 0);
  assert.equal(h.sync.dir, null);
});

test('manual sync commits pending board edits before writing', async () => {
  const parent = new Dir('Shared'), root = await notebook(parent, [page('note1', 'Old')]);
  let h, editing = false;
  h = harness({ view: { prepareExport() { if (editing) h.pages.set('note1', page('note1', 'Pending board edit', 40000)); } } });
  await h.sync.attach(parent, { existing: true });
  editing = true;
  await h.sync.now();
  assert.equal((await diskPage(root, 'note1')).title, 'Pending board edit');
});

test('connecting another PC preserves pending edits to a starter page even just after setup', async () => {
  const parent = new Dir('Shared'); await notebook(parent, [page('remote1', 'Remote')]);
  let h;
  h = harness({ pages: [page('seed1', 'Starter', 1000)], seedAt: 1000,
    view: { prepareExport() { h.pages.set('seed1', page('seed1', 'My pending edit', 1001)); } }
  });
  assert.equal(await h.sync.attach(parent, { existing: true }), true);
  assert.equal(h.pages.get('seed1').title, 'My pending edit');
  assert.equal(h.mutations.includes('wipe'), false);
  assert.equal(h.prompts.length, 1);
});

test('attach waits for an in-flight sync before changing the folder', async () => {
  const parent = new Dir('First'), next = new Dir('Second');
  const root = await notebook(parent, [page('note1', 'First')]);
  await notebook(next, [page('note2', 'Second')]);
  const h = harness(); await h.sync.attach(parent, { existing: true });
  const gate = deferred(); (await root.getDirectoryHandle('pages')).wait = gate.promise;
  const running = h.sync.run(); await settle();
  const attaching = h.sync.attach(next, { existing: true, choice: 'merge' }); await settle();
  assert.equal(h.sync.dir, parent);
  assert.equal(h.meta.get('syncLocation').handle, parent);
  gate.resolve(); await running; await attaching;
  assert.equal(h.sync.dir, next);
});

test('updater pause drains active work and prevents sync or connection changes until resumed', async () => {
  const parent = new Dir('Shared'), root = await notebook(parent, [page('note1', 'Old')]);
  const h = harness(); await h.sync.attach(parent, { existing: true });
  const gate = deferred(); (await root.getDirectoryHandle('pages')).wait = gate.promise;
  const running = h.sync.run(); await settle();
  let paused = false; const pausing = h.sync.pause().then(() => { paused = true; }); await settle();
  assert.equal(paused, false);
  gate.resolve(); await running; await pausing;
  h.pages.set('note1', page('note1', 'Keep in memory', 50000));
  assert.equal(await h.sync.now(), false);
  assert.equal(await h.sync.run(), false);
  assert.equal((await diskPage(root, 'note1')).title, 'Old');
  await assert.rejects(h.sync.attach(new Dir('Other')), /update is in progress/);
  h.sync.resume(); assert.equal(await h.sync.now(), true);
  assert.equal((await diskPage(root, 'note1')).title, 'Keep in memory');
});

test('new direct layout restores and legacy parent metadata still reconnects', async () => {
  const parent = new Dir('Shared'), root = await notebook(parent, [page('note1', 'Stored')]);
  for (const [record, direct] of [[new Map([['syncLocation', { handle: root, direct: true }]]), true], [new Map([['syncDir', parent]]), false]]) {
    const h = harness({ meta: record }); await h.sync.init(); await h.sync.idle();
    assert.equal(h.sync.direct, direct); assert.equal(h.pages.get('note1').title, 'Stored');
  }
});

test('restored folder is announced while its browser permission query is still pending', async () => {
  for (const direct of [false, true]) {
    const parent = new Dir('Shared'), root = await notebook(parent, [page('note1', 'Stored')]);
    const handle = direct ? root : parent, permission = deferred();
    let queried = false, finished = false;
    handle.queryPermission = () => { queried = true; return permission.promise; };
    const meta = new Map(direct ? [['syncLocation', { handle, direct }]] : [['syncDir', handle]]);
    const h = harness({ meta }), announcements = [];
    h.S.on('sync', () => announcements.push({ handle: h.sync.dir, direct: h.sync.direct }));
    const initialization = h.sync.init().then(() => { finished = true; });
    await settle();

    assert.equal(queried, true);
    assert.equal(finished, false, 'Browser permission remains unresolved');
    assert.ok(announcements.length > 0, 'Folder controls can render before browser permission resolves');
    assert.equal(announcements[0].handle, handle);
    assert.equal(announcements[0].direct, direct);
    assert.equal(h.pages.size, 0, 'Restoring the display does not sync before permission is granted');
    assert.deepEqual(h.mutations, []);

    permission.resolve('granted');
    await initialization;
    await h.sync.idle();
    assert.equal(h.pages.get('note1').title, 'Stored', 'Normal sync continues after permission is granted');
  }
});

test('disconnect tombstone does not resurrect the legacy folder on restart', async () => {
  const parent = new Dir('Shared'); await notebook(parent, [page('note1', 'Stored')]);
  const meta = new Map([['syncDir', parent]]), h = harness({ meta });
  await h.sync.init(); await h.sync.idle(); await h.sync.unlink();
  const reopened = harness({ meta }); await reopened.sync.init();
  assert.equal(reopened.sync.dir, null);
});

test('incomplete remote page data stops sync instead of overwriting it with a local copy', async () => {
  const parent = new Dir('Shared'), root = await notebook(parent, [page('note1', 'Initial')]);
  const h = harness(); await h.sync.attach(parent, { existing: true });
  const file = await (await root.getDirectoryHandle('pages')).getFileHandle('note1.json');
  file.data = '{incomplete'; file.modified = ++clock;
  h.pages.set('note1', page('note1', 'Local', 60000));
  assert.equal(await h.sync.now(), false);
  assert.equal(h.sync.state, 'error');
  assert.equal(file.data, '{incomplete');
});

test('opening either folder location publishes full text and note/board photos together', async () => {
  for (const direct of [false, true]) {
    const parent = new Dir('Shared'), original = illustratedPages(), root = await notebook(parent, original);
    await picture(root, 'photo1', 'original-photo-bytes');
    let publications = 0;
    const h = harness({ picked: direct ? root : parent, pages: [page('seed1', 'Starter', 1000)], seedAt: 1000,
      onPublish({ pages, images }) {
        publications++;
        assert.equal(images.has('photo1'), true, 'image bytes must exist before a page can be rendered');
        assert.equal(pages.get('note1').content.blocks[0].html, original[1].content.blocks[0].html);
        assert.equal(pages.get('board1').content.items[1].src, 'photo1');
      }
    });
    assert.equal(await h.sync.openExisting(), true);
    assert.equal(publications, 1);
    assert.equal(h.pages.size, 3);
    assert.equal(h.pages.get('note1').parentId, 'book1');
    assert.equal(h.pages.get('note1').content.blocks[1].cap, 'Original caption');
    assert.equal(h.pages.get('board1').content.items[0].text, '<b>Board text</b>');
    assert.equal(await h.images.get('photo1').blob.text(), 'original-photo-bytes');
    assert.equal((await root.getDirectoryHandle('pages')).children.size, 3, 'opening does not write starter pages into the selected folder');
    assert.equal(h.mutations.includes('wipe'), false);
  }
});

test('missing photo bytes preserve current notes and the previous connection', async () => {
  const old = new Dir('Old'), next = new Dir('Next');
  await notebook(old, [page('local1', 'Keep my note')]);
  const selected = await notebook(next, illustratedPages());
  const dir = await picture(selected, 'photo1', 'picture');
  dir.children.delete('photo1.png');
  const h = harness(); await h.sync.attach(old, { existing: true });
  const publications = h.mutations.length;
  await assert.rejects(h.sync.attach(next, { existing: true }), /picture.*not finished downloading/i);
  assert.equal(h.sync.dir, old);
  assert.equal(h.meta.get('syncLocation').handle, old);
  assert.equal(h.pages.size, 1);
  assert.equal(h.pages.get('local1').title, 'Keep my note');
  assert.equal(h.images.size, 0);
  assert.equal(h.mutations.length, publications);
  assert.equal((await selected.getDirectoryHandle('pages')).children.size, 3);
});

test('a referenced photo without metadata cannot silently open as a blank image', async () => {
  const parent = new Dir('Shared'), root = await notebook(parent, illustratedPages());
  const h = harness({ picked: root, pages: [page('seed1', 'Starter', 1000)], seedAt: 1000 });
  await assert.rejects(h.sync.openExisting(), /picture that is missing/);
  assert.equal(h.pages.get('seed1').title, 'Starter');
  assert.equal(h.sync.dir, null);
  assert.equal(h.meta.has('syncLocation'), false);
  assert.equal(h.mutations.length, 0);
});

test('an incomplete picture size prevents local replacement and remote writes', async () => {
  const parent = new Dir('Shared'), root = await notebook(parent, illustratedPages());
  await picture(root, 'photo1', 'half', 20000, { size: 40 });
  const h = harness({ picked: parent, pages: [page('local1', 'Local note')] });
  await assert.rejects(h.sync.openExisting(), /picture.*not finished downloading/i);
  assert.equal(h.pages.size, 1);
  assert.equal((await root.getDirectoryHandle('pages')).children.has('local1.json'), false);
  assert.equal(h.meta.size, 0);
});

test('failed atomic notebook storage restores the previous folder and leaves current pages intact', async () => {
  const old = new Dir('Old'), next = new Dir('Next');
  await notebook(old, [page('local1', 'Keep local')]);
  const root = await notebook(next, illustratedPages()); await picture(root, 'photo1', 'photo');
  const options = {}, h = harness(options);
  await h.sync.attach(old, { existing: true }); options.failSnapshot = true;
  await assert.rejects(h.sync.attach(next, { existing: true }), /Notebook storage full/);
  assert.equal(h.sync.dir, old);
  assert.equal(h.meta.get('syncLocation').handle, old);
  assert.equal(h.pages.size, 1);
  assert.equal(h.pages.get('local1').title, 'Keep local');
  assert.equal(h.images.size, 0);
});

test('normal sync stages a newly referenced photo before exposing a remote note update', async () => {
  const parent = new Dir('Shared'), root = await notebook(parent, [page('note1', 'Initial')]);
  const h = harness(); await h.sync.attach(parent, { existing: true });
  const incoming = illustratedPages()[1]; incoming.mod = incoming.updated = 30000;
  const pageDir = await root.getDirectoryHandle('pages');
  pageDir.children.set('note1.json', new FileHandle('note1.json', JSON.stringify(incoming)));
  const imageDir = await picture(root, 'photo1', 'downloaded-photo', 30000);
  imageDir.children.get('photo1.png').readError = true;
  h.pages.set('local1', page('local1', 'Pending local', 60000));
  assert.equal(await h.sync.now(), false);
  assert.equal(h.pages.get('note1').title, 'Initial');
  assert.equal(pageDir.children.has('local1.json'), false);
  imageDir.children.get('photo1.png').readError = false;
  assert.equal(await h.sync.now(), true);
  assert.equal(h.pages.get('note1').title, incoming.title);
  assert.equal(await h.images.get('photo1').blob.text(), 'downloaded-photo');
});

test('same-sized photo edits update binary data and reach another PC', async () => {
  const parent = new Dir('Shared'), root = await notebook(parent, illustratedPages());
  await picture(root, 'photo1', 'AAAA');
  const first = harness(), second = harness();
  await first.sync.attach(parent, { existing: true }); await second.sync.attach(parent, { existing: true });
  const previous = first.images.get('photo1');
  first.images.set('photo1', { ...previous, blob: new Blob(['BBBB'], { type: 'image/png' }), mod: 40000 });
  assert.equal(await first.sync.now(), true);
  assert.equal(await second.sync.now(), true);
  assert.equal(await second.images.get('photo1').blob.text(), 'BBBB');
});

test('photo bytes arriving after equal-sized metadata refresh without a second metadata change', async () => {
  const parent = new Dir('Shared'), root = await notebook(parent, illustratedPages());
  const dir = await picture(root, 'photo1', 'AAAA');
  const h = harness(); await h.sync.attach(parent, { existing: true });
  const metadata = dir.children.get('photo1.json');
  const next = JSON.parse(metadata.data); next.mod = 40000;
  metadata.data = JSON.stringify(next); metadata.modified = ++clock;
  assert.equal(await h.sync.now(), true);
  assert.equal(await h.images.get('photo1').blob.text(), 'AAAA');
  // Simulate OneDrive delivering the binary only after the JSON metadata.
  const file = dir.children.get('photo1.png'); file.data = new Blob(['BBBB']); file.modified = ++clock;
  assert.equal(await h.sync.now(), true);
  assert.equal(await h.images.get('photo1').blob.text(), 'BBBB');
  assert.equal(h.images.get('photo1').mod, 40000);
});

test('editing starter notes while folder photos load prevents adoption', async () => {
  const parent = new Dir('Shared'), root = await notebook(parent, illustratedPages());
  const dir = await picture(root, 'photo1', 'photo'), gate = deferred();
  dir.wait = gate.promise;
  const h = harness({ picked: parent, pages: [page('seed1', 'Starter', 1000)], seedAt: 1000 });
  const opening = h.sync.openExisting(); await settle();
  h.pages.set('seed1', page('seed1', 'My new text', 50000));
  gate.resolve(); await assert.rejects(opening, /notes changed while the folder/);
  assert.equal(h.pages.get('seed1').title, 'My new text');
  assert.equal(h.sync.dir, null);
  assert.equal(h.mutations.length, 0);
});

test('a newly captured unattached picture also prevents starter adoption', async () => {
  const parent = new Dir('Shared'), root = await notebook(parent, illustratedPages());
  const dir = await picture(root, 'photo1', 'photo'), gate = deferred();
  dir.wait = gate.promise;
  const h = harness({ picked: parent, pages: [page('seed1', 'Starter', 1000)], seedAt: 1000 });
  const opening = h.sync.openExisting(); await settle();
  h.images.set('newpic1', { id: 'newpic1', blob: new Blob(['my picture']), mod: 50000 });
  gate.resolve(); await assert.rejects(opening, /notes changed while the folder/);
  assert.equal(await h.images.get('newpic1').blob.text(), 'my picture');
  assert.equal(h.pages.has('seed1'), true);
  assert.equal(h.sync.dir, null);
});

test('a same-ID local photo edit during preflight aborts the stale remote snapshot', async () => {
  const parent = new Dir('Shared'), root = await notebook(parent, illustratedPages());
  const dir = await picture(root, 'photo1', 'AAAA');
  const options = {}, h = harness(options); await h.sync.attach(parent, { existing: true });
  const meta = dir.children.get('photo1.json'), next = JSON.parse(meta.data); next.mod = 40000;
  meta.data = JSON.stringify(next); meta.modified = ++clock;
  const gate = deferred(), image = dir.children.get('photo1.png');
  const originalGetFile = image.getFile.bind(image);
  image.getFile = async () => { await gate.promise; return originalGetFile(); };
  const syncing = h.sync.now(); await settle();
  const saved = h.images.get('photo1');
  h.images.set('photo1', { ...saved, blob: new Blob(['MINE']), mod: 50000 }); options.imageRevision = 1;
  gate.resolve();
  assert.equal(await syncing, false);
  assert.equal(await h.images.get('photo1').blob.text(), 'MINE');
  assert.match(h.sync.lastError, /Pictures changed/);
});

test('a real note image block without picture metadata cannot open as blank', async () => {
  const parent = new Dir('Shared');
  await notebook(parent, illustratedPages().filter(pg => pg.type !== 'board'));
  const h = harness({ pages: [page('local1', 'Keep my text')], picked: parent });
  await assert.rejects(h.sync.openExisting(), /picture that is missing/);
  assert.equal(h.pages.get('local1').title, 'Keep my text');
  assert.equal(h.pages.has('note1'), false);
  assert.equal(h.sync.dir, null);
  assert.equal(h.mutations.length, 0);
});

test('equal-version legacy local photos keep their bytes when remote binary is stale', async () => {
  const parent = new Dir('Shared'), root = await notebook(parent, illustratedPages());
  await picture(root, 'photo1', 'BAD!', 20000);
  const h = harness({ pages: illustratedPages(), images: [{ id: 'photo1', blob: new Blob(['GOOD']), mime: 'image/png', size: 4, mod: 20000 }] });
  assert.equal(await h.sync.attach(parent, { existing: true }), true);
  assert.equal(await h.images.get('photo1').blob.text(), 'GOOD');
  assert.equal(h.images.get('photo1').sourceFileModified, undefined);
  assert.equal(await h.sync.now(), true);
  assert.equal(await h.images.get('photo1').blob.text(), 'GOOD');
});

test('a same-page edit saved during photo preflight is preserved and synced', async () => {
  const parent = new Dir('Shared'), root = await notebook(parent, illustratedPages());
  const dir = await picture(root, 'photo1', 'AAAA');
  const h = harness(); await h.sync.attach(parent, { existing: true });
  const pages = await root.getDirectoryHandle('pages');
  const remote = { ...h.pages.get('note1'), title: 'Remote text', mod: 40000 };
  pages.children.set('note1.json', new FileHandle('note1.json', JSON.stringify(remote)));
  await picture(root, 'photo1', 'BBBB', 40000);
  const gate = deferred(), image = dir.children.get('photo1.png');
  const originalGetFile = image.getFile.bind(image);
  image.getFile = async () => { await gate.promise; return originalGetFile(); };
  const syncing = h.sync.now(); await settle();
  h.pages.set('note1', { ...h.pages.get('note1'), title: 'My saved text', mod: 50000 });
  gate.resolve();
  assert.equal(await syncing, true);
  assert.equal(h.pages.get('note1').title, 'My saved text');
  assert.equal((await diskPage(root, 'note1')).title, 'My saved text');
  assert.equal(await h.images.get('photo1').blob.text(), 'BBBB');
});

test('preflight keeps new local deletions while allowing old deletion records to expire', async () => {
  const parent = new Dir('Shared'), root = await notebook(parent, illustratedPages());
  const dir = await picture(root, 'photo1', 'AAAA');
  const h = harness(); await h.sync.attach(parent, { existing: true });
  h.S.settings.tomb['p:expired1'] = Date.now() - 181 * 24 * 60 * 60 * 1000;
  await picture(root, 'photo1', 'BBBB', 40000);
  const gate = deferred(), image = dir.children.get('photo1.png');
  const originalGetFile = image.getFile.bind(image);
  image.getFile = async () => { await gate.promise; return originalGetFile(); };
  const syncing = h.sync.now(); await settle();
  h.pages.delete('note1');
  const deletedAt = h.S.settings.tomb['p:note1'] = Date.now();
  gate.resolve();
  assert.equal(await syncing, true);
  assert.equal(h.S.settings.tomb['p:expired1'], undefined);
  assert.equal(h.S.settings.tomb['p:note1'], deletedAt);
  assert.equal(h.pages.has('note1'), false);
});

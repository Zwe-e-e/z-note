'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// Only synthetic stores and folder handles are used. The backup and sync logic
// are the production modules, so these tests exercise the complete round trip.
const page = (overrides = {}) => ({
  id: 'note1', type: 'note', title: 'Revision test', parentId: 'book1', order: 1,
  created: 100, updated: 200, mod: 300, fav: false,
  content: { blocks: [] }, ...overrides
});
const image = (overrides = {}) => ({
  id: 'photo1', mime: 'image/png', kind: 'image', name: 'Synthetic photo',
  w: 10, h: 20, created: 100, mod: 900,
  blob: new Blob(['edited image bytes'], { type: 'image/png' }), ...overrides
});
const backup = (pages, images = []) => ({ app: 'znote', version: 1, pages, images });

function harness({ pages: initialPages = [], images: initialImages = [] } = {}) {
  const pages = new Map(initialPages.map(p => [p.id, structuredClone(p)]));
  const images = new Map(initialImages.map(i => [i.id, structuredClone(i)]));
  const batches = [];
  const S = {
    pages, settings: { tomb: {}, style: {} }, memoryOnly: false,
    async flush() {}, async flushDataWork() {}, hasUnsaved: () => false,
    async listBlobs() { return [...images.values()]; },
    async wipeLocal() { pages.clear(); images.clear(); S.settings.tomb = {}; },
    blank: () => ({}), defaults: () => ({ tomb: {}, style: {} }),
    on() { return () => {}; }, emit() {}, saveSettings() {},
    imageRevision: () => 0, isDirty: () => false, get: id => pages.get(id),
    async applySyncSnapshot(snapshot) {
      if (snapshot.replace) { pages.clear(); images.clear(); }
      for (const id of snapshot.deletedPages || []) pages.delete(id);
      for (const id of snapshot.deletedImages || []) images.delete(id);
      for (const p of snapshot.pages || []) pages.set(p.id, p);
      for (const i of snapshot.images || []) images.set(i.id, i);
      S.settings.tomb = snapshot.tomb;
    }
  };
  const ZN = {
    store: S,
    db: {
      async all(store) { return [...(store === 'blobs' ? images : pages).values()]; },
      async syncBatch(batch) {
        batches.push(batch);
        if (batch.replace) { pages.clear(); images.clear(); }
        for (const p of batch.pages) pages.set(p.id, p);
        for (const i of batch.images) images.set(i.id, i);
        if (batch.settings) S.settings = batch.settings;
      }
    },
    ui: { toast() {} },
    util: {
      cleanHTML: text => text, text: text => text,
      // Image decoding has separate asset-validation coverage; this fixture
      // isolates revision ordering while retaining the real restore/sync flow.
      async imageSize() { return { w: 10, h: 20 }; },
      async blobToDataURL(blob) {
        return 'data:' + blob.type + ';base64,' + Buffer.from(await blob.arrayBuffer()).toString('base64');
      },
      dataURLToBlob(data) {
        const match = /^data:([^;]+);base64,(.*)$/.exec(data);
        if (!match) throw new Error('Invalid fixture data URL');
        return new Blob([Buffer.from(match[2], 'base64')], { type: match[1] });
      },
      debounce(fn) { const debounced = () => {}; debounced.cancel = () => {}; return debounced; }
    }
  };
  const context = {
    ZN, Blob, console, setTimeout, clearTimeout, setInterval() {}, addEventListener() {},
    document: { visibilityState: 'visible', addEventListener() {}, getElementById() { return null; } },
    localStorage: { setItem() {} }
  };
  context.window = context;
  vm.createContext(context);
  for (const file of ['settings.js', 'sync.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/js', file), 'utf8'), context, { filename: file });
  }
  return { ZN, pages, images, batches };
}

let fileClock = 1000;
class MemoryFile {
  constructor(name, value) { this.name = name; this.kind = 'file'; this.value = value; this.modified = ++fileClock; }
  async getFile() {
    const blob = this.value instanceof Blob ? this.value : new Blob([this.value]);
    return { lastModified: this.modified, size: blob.size, text: () => blob.text(), arrayBuffer: () => blob.arrayBuffer() };
  }
  async createWritable() {
    let value;
    return { write: async next => { value = next; }, close: async () => { this.value = value; this.modified = ++fileClock; } };
  }
}
class MemoryDirectory {
  constructor(name) { this.name = name; this.kind = 'directory'; this.children = new Map(); }
  async getDirectoryHandle(name, options = {}) { return this.handle(name, options, () => new MemoryDirectory(name)); }
  async getFileHandle(name, options = {}) { return this.handle(name, options, () => new MemoryFile(name, '')); }
  handle(name, options, make) {
    if (!this.children.has(name) && options.create) this.children.set(name, make());
    if (!this.children.has(name)) throw Object.assign(new Error('Missing synthetic file'), { name: 'NotFoundError' });
    return this.children.get(name);
  }
  async *entries() { yield* this.children; }
  async removeEntry(name) { this.children.delete(name); }
}
async function remoteNotebook(p, im) {
  const root = new MemoryDirectory('Z Note notebook');
  const pages = await root.getDirectoryHandle('pages', { create: true });
  const images = await root.getDirectoryHandle('images', { create: true });
  await root.getDirectoryHandle('deleted', { create: true });
  pages.children.set(p.id + '.json', new MemoryFile(p.id + '.json', JSON.stringify(p)));
  const { blob, ...metadata } = im;
  metadata.file = im.id + '.png'; metadata.size = blob.size;
  images.children.set(im.id + '.json', new MemoryFile(im.id + '.json', JSON.stringify(metadata)));
  images.children.set(metadata.file, new MemoryFile(metadata.file, blob));
  return { root, images };
}

for (const mode of ['merge', 'replace']) {
  test(mode + ' after a synced reset keeps the restored notebook and its photo on the next sync', async () => {
    // Simulate a second PC with a fast clock. The reset can leave different
    // deletion times for each record, including times later than Date.now().
    const book = page({ id: 'book1', type: 'notebook', parentId: null, mod: Date.now() + 60000 });
    const note = page({ content: { blocks: [
      { id: 'block1', t: 'image', src: 'photo1' },
      { id: 'block2', t: 'image', src: 'gone1' }
    ] } });
    const photo = image({ mod: Date.now() + 120000 });
    const h = harness({ pages: [book, note], images: [photo] });
    const { sync, settings, store } = h.ZN;
    store.settings.tomb['i:gone1'] = Date.now() - 1000;
    const data = JSON.parse(JSON.stringify(await settings.exportAll()));
    const { root, images } = await remoteNotebook(note, photo);
    Object.assign(sync, { dir: root, direct: true, state: 'ready' });
    const seed = page({ id: 'seed1', type: 'notebook', parentId: null });
    assert.equal(await sync.resetAll(() => h.pages.set(seed.id, seed)), true, sync.lastError);
    const marks = { ...store.settings.tomb };
    assert.equal(h.pages.has(note.id), false);
    assert.equal(h.images.size, 0);
    assert.equal(marks['i:gone1'], data.settings.tomb['i:gone1']);

    const result = await settings.importData(data, mode);
    assert.equal(result.pages, 2);
    assert.equal(result.images, 1);
    assert.equal(await sync.now(), true, sync.lastError);
    for (const original of [book, note]) {
      const restored = h.pages.get(original.id);
      assert.ok(restored, 'sync removed restored ' + original.id);
      assert.equal(restored.mod, marks['p:' + original.id] + 1);
      assert.equal(restored.created, original.created);
      assert.equal(restored.updated, original.updated);
    }
    assert.equal(h.images.get(photo.id).mod, marks['i:photo1'] + 1);
    assert.equal(h.images.get(photo.id).created, photo.created);
    assert.equal(await h.images.get(photo.id).blob.text(), await photo.blob.text());
    assert.equal(h.pages.get(note.id).content.blocks[1].src, 'gone1');
    assert.equal(store.settings.tomb['i:gone1'], marks['i:gone1']);
    assert.equal(h.images.has('gone1'), false);
    assert.equal(images.children.has('gone1.json'), false);

    // A second device sees the restored data despite the folder's .del files.
    const second = harness();
    Object.assign(second.ZN.sync, { dir: root, direct: true, state: 'ready' });
    assert.equal(await second.ZN.sync.now(), true, second.ZN.sync.lastError);
    assert.equal(second.pages.get(note.id).parentId, book.id);
    assert.equal(second.pages.get(book.id).mod, marks['p:book1'] + 1);
    assert.equal(await second.images.get(photo.id).blob.text(), await photo.blob.text());
    assert.equal(second.images.has('gone1'), false);
  });

  test(mode + ' adjusts only revisions at or below their own deletion time', async () => {
    const h = harness();
    h.ZN.store.settings.tomb = { 'p:note1': 300, 'i:photo1': 900, 'p:note2': 298, 'i:photo2': 895, 'p:other': 2000 };
    await h.ZN.settings.importData(backup(
      [page(), page({ id: 'note2' }), page({ id: 'note3' })],
      [image(), image({ id: 'photo2' }), image({ id: 'photo3' })]
    ), mode);
    assert.deepEqual([...h.pages.values()].map(p => p.mod), [301, 300, 300]);
    assert.deepEqual([...h.images.values()].map(i => i.mod), [901, 900, 900]);
  });
}

test('merge compares original revisions before considering older backup records for recovery', async () => {
  const local = page({ mod: 700, title: 'Newer local note' });
  const h = harness({ pages: [local], images: [image({ mod: 1200 })] });
  h.ZN.store.settings.tomb = { 'p:note1': 700, 'i:photo1': 1200 };
  const result = await h.ZN.settings.importData(backup([page()], [image()]), 'merge');
  assert.equal(result.pages, 0);
  assert.equal(result.images, 0);
  assert.deepEqual(h.pages.get(local.id), local);
  assert.equal(h.images.get('photo1').mod, 1200);
});

test('backup round trip preserves image revision and a later sync cannot replace it with older bytes', async () => {
  const illustrated = page({ content: { blocks: [{ id: 'block1', t: 'image', src: 'photo1' }] } });
  const original = harness({ pages: [illustrated], images: [image()] });
  // Serializing to JSON also tests the format actually downloaded to disk.
  const exported = JSON.parse(JSON.stringify(await original.ZN.settings.exportAll()));
  assert.equal(exported.images[0].created, 100);
  assert.equal(exported.images[0].mod, 900);
  const restored = harness();
  await restored.ZN.settings.importData(exported, 'replace');
  assert.equal(restored.images.get('photo1').mod, 900);
  assert.equal(await restored.images.get('photo1').blob.text(), 'edited image bytes');
  const remote = await remoteNotebook(illustrated, image({ mod: 500, blob: new Blob(['older folder bytes'], { type: 'image/png' }) }));
  Object.assign(restored.ZN.sync, { dir: remote.root, direct: true, state: 'ready' });
  assert.equal(await restored.ZN.sync.now(), true, restored.ZN.sync.lastError);
  assert.equal(restored.images.get('photo1').mod, 900);
  assert.equal(await restored.images.get('photo1').blob.text(), 'edited image bytes');
  assert.equal(await (await remote.images.getFileHandle('photo1.png')).getFile().then(f => f.text()), 'edited image bytes');
  const metadata = JSON.parse(await (await (await remote.images.getFileHandle('photo1.json')).getFile()).text());
  assert.equal(metadata.mod, 900);
});

test('legacy image backups without mod keep their creation revision', async () => {
  const h = harness();
  const legacy = image(); delete legacy.mod;
  await h.ZN.settings.importData(backup([page()], [legacy]), 'replace');
  assert.equal(h.images.get('photo1').created, 100);
  assert.equal(h.images.get('photo1').mod, 100);
});

test('invalid image revisions fall back to valid creation metadata', async t => {
  for (const mod of [Infinity, -Infinity, NaN, -20, 0, 'not a date']) {
    await t.test(String(mod), async () => {
      const h = harness();
      await h.ZN.settings.importData(backup([page()], [image({ mod })]), 'replace');
      assert.equal(h.images.get('photo1').mod, 100);
      assert.equal(Number.isFinite(h.images.get('photo1').mod), true);
    });
  }
});

test('merge imports newer favourite and notebook-move metadata even when content updated is equal', async t => {
  for (const change of [{ fav: true }, { parentId: 'book2', order: 7 }]) {
    await t.test(Object.keys(change).join(', '), async () => {
      const h = harness({ pages: [page()] });
      const result = await h.ZN.settings.importData(backup([page({ mod: 900, ...change })]), 'merge');
      assert.equal(result.pages, 1);
      assert.equal(h.pages.get('note1').mod, 900);
      for (const [key, value] of Object.entries(change)) assert.equal(h.pages.get('note1')[key], value);
    });
  }
});

test('older or tied backup page revisions never overwrite newer local metadata', async t => {
  for (const mod of [300, 900]) {
    await t.test('incoming mod ' + mod, async () => {
      const local = page({ mod: 900, fav: true, parentId: 'book2', order: 7 });
      const h = harness({ pages: [local] });
      const result = await h.ZN.settings.importData(backup([page({ mod, updated: 950 })]), 'merge');
      assert.equal(result.pages, 0);
      assert.deepEqual(h.pages.get('note1'), local);
    });
  }
});

test('legacy pages use updated then created for merge revision ordering', async t => {
  for (const [name, timestamps, expected] of [
    ['newer updated', { updated: 500 }, 1],
    ['older updated', { updated: 100 }, 0],
    ['newer created only', { created: 500 }, 1],
    ['older created only', { created: 100 }, 0]
  ]) {
    await t.test(name, async () => {
      const local = page();
      const legacy = { ...page({ fav: true }), ...timestamps }; delete legacy.mod;
      if (!Object.hasOwn(timestamps, 'updated')) delete legacy.updated;
      const h = harness({ pages: [local] });
      const result = await h.ZN.settings.importData(backup([legacy]), 'merge');
      assert.equal(result.pages, expected);
      assert.equal(h.pages.get('note1').fav, !!expected);
      if (expected) assert.equal(h.pages.get('note1').mod, timestamps.updated || timestamps.created);
      else assert.deepEqual(h.pages.get('note1'), local);
    });
  }
});

test('legacy local pages also use updated then created rather than losing newer local edits', async t => {
  for (const timestamp of ['updated', 'created']) {
    await t.test(timestamp, async () => {
      const local = page({ [timestamp]: 900, fav: true }); delete local.mod;
      if (timestamp === 'created') delete local.updated;
      const h = harness({ pages: [local] });
      const result = await h.ZN.settings.importData(backup([page({ mod: 500, updated: 950 })]), 'merge');
      assert.equal(result.pages, 0);
      assert.deepEqual(h.pages.get('note1'), local);
    });
  }
});

test('invalid or absent page revisions cannot make an old backup newer than local work', async t => {
  for (const mod of [Infinity, -Infinity, NaN, -20, 0, 'not a date']) {
    await t.test(String(mod), async () => {
      const h = harness({ pages: [page({ fav: true })] });
      const result = await h.ZN.settings.importData(backup([page({ mod, updated: 100 })]), 'merge');
      assert.equal(result.pages, 0);
      assert.equal(h.pages.get('note1').fav, true);
    });
  }
  await t.test('all timestamps absent', async () => {
    const h = harness({ pages: [page({ fav: true })] });
    const undated = page(); delete undated.created; delete undated.updated; delete undated.mod;
    const result = await h.ZN.settings.importData(backup([undated]), 'merge');
    assert.equal(result.pages, 0);
    assert.equal(h.pages.get('note1').fav, true);
  });
});

test('same-ID image merge imports only newer bytes and preserves older or tied local versions', async t => {
  for (const [incomingMod, expected] of [[900, 1], [100, 0], [500, 0]]) {
    await t.test('incoming mod ' + incomingMod, async () => {
      const h = harness({ images: [image({ mod: 500, blob: new Blob(['local bytes'], { type: 'image/png' }) })] });
      const result = await h.ZN.settings.importData(backup([], [image({ mod: incomingMod })]), 'merge');
      assert.equal(result.images, expected);
      assert.equal(h.images.get('photo1').mod, expected ? incomingMod : 500);
      assert.equal(await h.images.get('photo1').blob.text(), expected ? 'edited image bytes' : 'local bytes');
    });
  }
});

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const os = require('node:os');
const childProcess = require('node:child_process');
const { createBackup, writeBackup } = require('../scripts/create-mobile-test-backup.cjs');
const read = relative => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');
const source = { android: read('android/web/android.js'), ios: read('ios/web/ios.js'), mobile: read('app/js/mobile.js'), settings: read('app/js/settings.js'), budget: read('app/js/home.js') };
const clone = value => structuredClone(value);
const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
// A large synthetic receipt ensures the real bridge must send several chunks.
const receiptBytes = Buffer.from('%PDF-1.7\n' + 'synthetic invoice\n'.repeat(15000) + '%%EOF\n');
const syntheticPages = () => [
  { id: 'book1', type: 'notebook', title: 'Test notebook', created: 100, updated: 200, mod: 300, content: {} },
  { id: 'note1', type: 'note', title: 'Notes မြန်မာ 🌱', parentId: 'book1', fav: true, created: 100, updated: 200, mod: 900,
    content: { blocks: [{ id: 'text1', t: 'p', html: 'Receipt and photo\nKeep this text' }, { id: 'photo-block', t: 'image', src: 'photo1', cap: 'Original photo' }] } },
  { id: 'budget1', type: 'budget', title: 'Project costs', parentId: 'book1', created: 100, updated: 500, mod: 600,
    content: { currency: 'SGD', expenses: [{ id: 'expense1', amount: 1250, category: 'Supplies', attachments: ['receipt1'] }] } }
];
const syntheticImages = () => [
  { id: 'photo1', kind: 'image', mime: 'image/png', blob: new Blob([pngBytes], { type: 'image/png' }), created: 100, mod: 900, w: 1, h: 1 },
  { id: 'receipt1', kind: 'attachment', mime: 'application/pdf', blob: new Blob([receiptBytes], { type: 'application/pdf' }), created: 110, mod: 950, name: 'Invoice.pdf' }
];
function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}

function harness(platform, options = {}) {
  const pages = new Map(syntheticPages().map(page => [page.id, clone(page)]));
  const images = new Map(syntheticImages().map(image => [image.id, clone(image)]));
  const meta = new Map([['syncLocation', { handle: { mobileHandle: true, googleDrive: true, platform, treeId: 'this-device-file',
    name: 'Test notebook.znote.json', kind: 'directory' }, direct: true }]]);
  const settings = { seeded: true, backupAt: 77, style: { paper: 'cream' }, tomb: {}, sourceFolderPath: 'Google Drive / Test notebook.znote.json' };
  const calls = [], saved = [], sessions = new Map(), toasts = [], commits = [];
  const finishing = deferred();
  let nativeWindow;
  const S = {
    pages, settings, memoryOnly: false,
    async flush() {}, async flushDataWork() {}, async checkpoint() {}, hasUnsaved: () => false,
    async listBlobs() { return [...images.values()]; },
    defaults: () => ({ seeded: false, tomb: {}, style: { paper: 'cream' } }), blank: () => ({}),
    setSetting(key, value) { S.settings[key] = value; },
    async attachmentInfo(blob) {
      if (!blob || blob.type !== 'application/pdf' || !Buffer.from(await blob.arrayBuffer()).equals(options.receiptBytes || receiptBytes)) throw new Error('Invalid receipt');
      return { mime: 'application/pdf', size: blob.size };
    }
  };
  const ZN = { store: S, sync: {}, updates: {}, views: {}, ui: { toast(message, options) { toasts.push({ message, options }); } }, util: {
    cleanHTML: text => text, text: text => text, ymd: () => '2026-12-03',
    async imageSize(blob) { return Buffer.from(await blob.arrayBuffer()).equals(pngBytes) ? { w: 1, h: 1 } : { w: 0, h: 0 }; },
    async blobToDataURL(blob) { return 'data:' + blob.type + ';base64,' + Buffer.from(await blob.arrayBuffer()).toString('base64'); },
    dataURLToBlob(value) {
      const match = /^data:([^;]+);base64,(.*)$/.exec(value);
      if (!match) throw new Error('Invalid data URL');
      return new Blob([Buffer.from(match[2], 'base64')], { type: match[1] });
    }
  }, budget: {
    normalizeContent: clone,
    attachmentIds: page => page.content.expenses.flatMap(expense => expense.attachments || [])
  }, db: {
    async all(name) { assert.equal(name, 'blobs'); return [...images.values()]; },
    async syncBatch(spec) {
      commits.push(clone(spec));
      if (spec.replace) { pages.clear(); images.clear(); }
      for (const page of spec.pages) pages.set(page.id, clone(page));
      for (const image of spec.images) images.set(image.id, clone(image));
      if (spec.settings) S.settings = clone(spec.settings);
    }
  } };
  async function backend(message) {
    const { method, args } = message;
    if (method === 'export.begin') { sessions.set('export1', { size: args.size, chunks: [], name: args.name }); return { writeId: 'export1' }; }
    if (method === 'export.chunk') {
      const stage = sessions.get(args.writeId);
      if (options.failChunk && stage.chunks.length === 1) throw new DOMException('Storage became unavailable', 'NotReadableError');
      assert.equal(args.offset, stage.chunks.reduce((n, bytes) => n + bytes.length, 0));
      stage.chunks.push(Buffer.from(args.base64, 'base64')); return {};
    }
    if (method === 'export.finish') {
      finishing.resolve();
      if (options.finishGate) await options.finishGate;
      if (options.cancel) throw new DOMException('The file picker was cancelled', 'AbortError');
      const stage = sessions.get(args.writeId), bytes = Buffer.concat(stage.chunks);
      assert.equal(bytes.length, stage.size);
      saved.push({ name: stage.name, bytes }); sessions.delete(args.writeId); return { saved: true };
    }
    if (method === 'export.abort') { sessions.delete(args.writeId); return { aborted: true }; }
    throw new Error('Unexpected native or cloud operation: ' + method);
  }
  const bridge = { postMessage(raw) {
    const message = JSON.parse(raw); calls.push(message);
    Promise.resolve().then(() => backend(message)).then(result => reply({ id: message.id, ok: true, result }),
      error => reply({ id: message.id, ok: false, error: { name: error.name, message: error.message } }));
  } };
  function reply(message) { (platform === 'ios' ? nativeWindow.ZNoteIOS : bridge).onmessage({ data: JSON.stringify(message) }); }
  nativeWindow = platform === 'ios' ? { ZN, webkit: { messageHandlers: { ZNoteIOS: bridge } } } : { ZN, ZNoteAndroid: bridge };
  const context = vm.createContext({ window: nativeWindow, Blob, File, DOMException, Uint8Array, atob, btoa, console, setTimeout, clearTimeout,
    document: { documentElement: { classList: { add() {} } }, addEventListener() {} }, localStorage: { setItem() {} } });
  for (const script of [source[platform], source.mobile, source.settings]) vm.runInContext(script, context);
  if (options.realBudget) vm.runInContext(source.budget, context);
  ZN.mobile.prepare();
  async function snapshot() {
    return { pages: clone([...pages]), settings: clone(S.settings), meta: clone([...meta]),
      images: await Promise.all([...images].map(async ([id, image]) => [id, { ...image, blob: Buffer.from(await image.blob.arrayBuffer()).toString('base64') }])) };
  }
  return { ZN, pages, images, meta, calls, saved, sessions, toasts, commits, finishing, snapshot };
}

for (const platform of ['android', 'ios']) {
  test(platform + ': local folder export round-trips photos, receipts and notes without changing cloud settings', async () => {
    const original = harness(platform);
    const location = clone(original.meta.get('syncLocation'));
    const name = await original.ZN.settings.download({ localCopy: true });
    assert.equal(name, 'Z Note local copy 2026-12-03.json');
    assert.equal(original.saved[0].name, name);
    assert.ok(original.calls.every(call => call.method.startsWith('export.')));
    assert.deepEqual(original.meta.get('syncLocation'), location);
    const restore = harness(platform);
    restore.pages.clear(); restore.images.clear();
    await restore.ZN.settings.importData(JSON.parse(original.saved[0].bytes.toString()), 'replace');
    assert.equal(restore.pages.get('note1').title, original.pages.get('note1').title);
    assert.deepEqual(Buffer.from(await restore.images.get('photo1').blob.arrayBuffer()), pngBytes);
    assert.deepEqual(Buffer.from(await restore.images.get('receipt1').blob.arrayBuffer()), receiptBytes);
  });
  test(platform + ': native backup confirmation completes before reporting success, and its JSON restores on the other phone platform', async () => {
    const gate = deferred(), original = harness(platform, { finishGate: gate.promise });
    const pending = original.ZN.settings.download();
    await original.finishing.promise;
    assert.equal(original.ZN.store.settings.backupAt, 77);
    assert.equal(original.toasts.length, 0);
    assert.equal(original.saved.length, 0);
    gate.resolve();
    assert.equal(await pending, 'Z Note backup 2026-12-03.json');
    assert.ok(original.ZN.store.settings.backupAt > 77);
    assert.equal(original.toasts.length, 1); assert.match(original.toasts[0].message, /Backup saved/);
    assert.ok(original.calls.filter(call => call.method === 'export.chunk').length > 1);
    assert.equal(original.sessions.size, 0);
    const exported = JSON.parse(original.saved[0].bytes.toString());
    assert.equal(exported.images.find(image => image.id === 'photo1').mod, 900);
    assert.equal(exported.images.find(image => image.id === 'receipt1').mod, 950);
    const restored = harness(platform === 'android' ? 'ios' : 'android');
    const connection = clone(restored.meta.get('syncLocation'));
    await restored.ZN.settings.importData(exported, 'replace');
    assert.equal(restored.pages.get('note1').title, 'Notes မြန်မာ 🌱');
    assert.equal(restored.pages.get('note1').mod, 900);
    assert.equal(restored.pages.get('note1').fav, true);
    assert.equal(restored.images.get('photo1').mod, 900);
    assert.deepEqual(Buffer.from(await restored.images.get('photo1').blob.arrayBuffer()), pngBytes);
    assert.equal(restored.images.get('receipt1').mod, 950);
    assert.deepEqual(Buffer.from(await restored.images.get('receipt1').blob.arrayBuffer()), receiptBytes);
    assert.deepEqual(restored.meta.get('syncLocation'), connection, 'Restore does not replace the phone-specific Google Drive link');
    assert.equal(restored.calls.length, 0, 'Local restore needs no network or sign-in');
  });

  for (const failure of ['cancel', 'failChunk']) {
    test(platform + ': ' + failure + ' clears the staged export without changing notes, folder settings or last successful backup', async () => {
      const h = harness(platform, { [failure]: true }), before = await h.snapshot();
      await assert.rejects(h.ZN.settings.download(), { name: failure === 'cancel' ? 'AbortError' : 'NotReadableError' });
      assert.deepEqual(await h.snapshot(), before);
      assert.equal(h.saved.length, 0); assert.equal(h.sessions.size, 0);
      assert.equal(h.calls.filter(call => call.method === 'export.abort').length, 1);
      assert.equal(h.toasts.some(toast => /Backup saved/.test(toast.message)), false);
      if (failure === 'failChunk') assert.equal(h.calls.some(call => call.method === 'export.finish'), false);
    });
  }

  test(platform + ': a mobile backup missing its referenced photo cannot replace the current notebook', async () => {
    const original = harness(platform); await original.ZN.settings.download();
    const backup = JSON.parse(original.saved[0].bytes.toString());
    backup.images = backup.images.filter(image => image.id !== 'photo1');
    const target = harness(platform), before = await target.snapshot();
    await assert.rejects(target.ZN.settings.importData(backup, 'replace'), /photo is missing/);
    assert.equal(target.commits.length, 0);
    assert.deepEqual(await target.snapshot(), before);
    assert.equal(target.calls.length, 0);
  });

  test(platform + ': the generated manual-test notebook imports with all task priorities, shared photo and verified budget totals', async () => {
    const fixture = JSON.parse(JSON.stringify(createBackup()));
    const receipt = Buffer.from(fixture.images.find(image => image.kind === 'attachment').data.split(',')[1], 'base64');
    const h = harness(platform, { realBudget: true, receiptBytes: receipt });
    const connection = clone(h.meta.get('syncLocation'));
    const result = await h.ZN.settings.importData(fixture, 'replace');
    assert.equal(result.pages, 5); assert.equal(result.images, 2);
    assert.equal(h.pages.get('mobilebook01').title, 'Z Note Mobile Test - Synthetic');
    const tasks = h.pages.get('mobiletasks01').content.tasks;
    assert.deepEqual(Array.from(tasks.filter(task => !task.done), task => task.priority), ['A', 'B', 'C']);
    assert.equal(tasks.filter(task => task.done).length, 1);
    assert.match(h.pages.get('mobilenote01').content.blocks[1].html, /<strong>Bold test<\/strong>/);
    assert.equal(h.pages.get('mobilenote01').content.blocks[2].src, 'mobilephoto01');
    assert.equal(h.pages.get('mobileboard01').content.items[1].src, 'mobilephoto01');
    const content = h.pages.get('mobilebudget01').content;
    for (const period of [
      { type: 'project', start: '2026-12-01', end: '2026-12-31' },
      { type: 'monthly', month: '2026-12' }, { type: 'yearly', year: '2026' }, { type: 'weekly', date: '2026-12-03' }
    ]) {
      const summary = h.ZN.budget.periodSummary(content, period);
      assert.equal(summary.currency, 'SGD'); assert.equal(summary.count, 2);
      assert.equal(summary.spent, 2000); assert.equal(summary.budget, 10000); assert.equal(summary.remaining, 8000);
      assert.deepEqual(Array.from(summary.categories, category => [category.name, category.percentage]), [['Supplies', 62.5], ['Travel', 37.5]]);
    }
    assert.deepEqual(Buffer.from(await h.images.get('mobilephoto01').blob.arrayBuffer()), pngBytes);
    assert.deepEqual(Buffer.from(await h.images.get('mobilereceipt01').blob.arrayBuffer()), receipt);
    assert.ok(h.images.get('mobilephoto01').mod > h.images.get('mobilephoto01').created);
    assert.ok(h.images.get('mobilereceipt01').mod > h.images.get('mobilereceipt01').created);
    assert.deepEqual(h.meta.get('syncLocation'), connection);
  });
}

test('the fixture generator requires an explicit path and refuses to overwrite a file without the explicit option', () => {
  const script = path.join(__dirname, '../scripts/create-mobile-test-backup.cjs');
  const noPath = childProcess.spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(noPath.status, 1); assert.match(noPath.stderr, /Usage:/);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'znote-mobile-fixture-'));
  try {
    const file = path.join(folder, 'test.json');
    writeBackup(file);
    const generated = fs.readFileSync(file, 'utf8');
    assert.equal(JSON.parse(generated).pages.length, 5);
    fs.writeFileSync(file, 'existing file must survive');
    assert.throws(() => writeBackup(file), { code: 'EEXIST' });
    assert.equal(fs.readFileSync(file, 'utf8'), 'existing file must survive');
    const overwrite = childProcess.spawnSync(process.execPath, [script, file, '--overwrite'], { encoding: 'utf8' });
    assert.equal(overwrite.status, 0, overwrite.stderr);
    assert.equal(fs.readFileSync(file, 'utf8'), generated);
  } finally {
    assert.equal(path.dirname(path.resolve(folder)), path.resolve(os.tmpdir()));
    assert.match(path.basename(folder), /^znote-mobile-fixture-/);
    fs.rmSync(folder, { recursive: true });
  }
});

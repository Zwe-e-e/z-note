'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const clone = value => structuredClone(value);
const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
const pdfBytes = (() => {
  let text = '%PDF-1.4\n';
  const offsets = [0];
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << >> >>'];
  for (let i = 0; i < objects.length; i++) { offsets.push(Buffer.byteLength(text)); text += (i + 1) + ' 0 obj\n' + objects[i] + '\nendobj\n'; }
  const start = Buffer.byteLength(text);
  text += 'xref\n0 4\n0000000000 65535 f \n' + offsets.slice(1).map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('');
  text += 'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF\n';
  return Buffer.from(text);
})();
const png = () => new Blob([pngBytes], { type: 'image/png' });
const dataURL = (type, bytes) => 'data:' + type + ';base64,' + Buffer.from(bytes).toString('base64');
const photo = (id = 'photo1', extra = {}) => ({ id, kind: 'image', mime: 'image/png', created: 100, mod: 300, w: 1, h: 1, data: dataURL('image/png', pngBytes), ...extra });
const note = (id = 'newnote', type = 'image', src = 'photo1') => ({ id, type: 'note', title: 'Photo note', created: 100, updated: 500, mod: 500, content: { blocks: [{ id: 'block1', t: type, src, cap: 'Preserve this photo' }] } });
const board = () => ({ id: 'newboard', type: 'board', title: 'Photo board', created: 100, updated: 500, mod: 500, content: { items: [{ id: 'item1', kind: 'image', src: 'photo1', x: 20, y: 30, w: 100, h: 80 }] } });
const budget = () => ({ id: 'budget1', type: 'budget', title: 'Expenses', created: 100, updated: 500, mod: 500, content: { expenses: [{ id: 'expense1', attachments: ['photo1'] }] } });
const backup = (pages, images = [], settings = { tomb: {}, style: { paper: 'white' } }) => ({ app: 'znote', version: 1, pages: clone(pages), images: clone(images), settings: clone(settings) });

function harness(options = {}) {
  const oldPage = { id: 'keepnote', type: 'note', title: 'Keep existing text', created: 10, updated: 10, mod: 10, content: { blocks: [{ id: 'keeptext', t: 'p', html: 'My original notes' }] } };
  const oldPhoto = { id: 'keepimage', kind: 'image', mime: 'image/png', blob: png(), created: 10, mod: 10 };
  const state = {
    pages: new Map((options.pages || [oldPage]).map(p => [p.id, clone(p)])),
    blobs: new Map([oldPhoto, ...(options.blobs || [])].map(b => [b.id, clone(b)])),
    settings: { seeded: true, tomb: clone(options.tomb || {}), style: { paper: 'cream' }, sourceFolderPath: 'C:\\Notebook on this PC' }
  };
  const commits = [], decoded = [];
  const S = {
    pages: state.pages, settings: state.settings, memoryOnly: !!options.memoryOnly,
    async checkpoint() {}, async flush() {}, async listBlobs() { return Array.from(state.blobs.values(), clone); },
    defaults: () => ({ seeded: false, tomb: {}, style: { paper: 'cream' } }),
    blank: type => type === 'board' ? { items: [] } : { blocks: [] },
    async attachmentInfo(blob) {
      if (blob && blob.type === 'application/pdf' && Buffer.from(await blob.arrayBuffer()).equals(pdfBytes)) return { mime: 'application/pdf' };
      if (!blob || !blob.size || blob.type !== 'image/png' || !Buffer.from(await blob.arrayBuffer()).equals(pngBytes)) throw new Error('Invalid receipt bytes');
      return { mime: 'image/png' };
    }
  };
  const ZN = { store: S, ui: {}, util: {
    cleanHTML: value => value, text: value => value,
    dataURLToBlob(value) {
      const m = /^data:([^;,]+);base64,([A-Za-z0-9+/]*={0,2})$/.exec(value);
      if (!m) throw new Error('Malformed image data URL');
      return new Blob([Buffer.from(m[2], 'base64')], { type: m[1] });
    },
    async imageSize(blob) {
      decoded.push(blob);
      const valid = blob && blob.type === 'image/png' && Buffer.from(await blob.arrayBuffer()).equals(pngBytes);
      return valid ? { w: 1, h: 1 } : { w: 0, h: 0 };
    }
  }, budget: {
    normalizeContent: clone,
    attachmentIds: page => page.content.expenses.flatMap(expense => expense.attachments || [])
  }, db: {
    async all(store) { assert.equal(store, 'blobs'); return Array.from(state.blobs.values(), clone); },
    async syncBatch(spec) {
      commits.push(clone(spec));
      if (spec.replace) { state.pages.clear(); state.blobs.clear(); }
      for (const p of spec.pages || []) state.pages.set(p.id, clone(p));
      for (const b of spec.images || []) state.blobs.set(b.id, clone(b));
      if (spec.settings) state.settings = clone(spec.settings);
    }
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/js/settings.js'), 'utf8'), {
    window: { ZN }, Blob, console, setTimeout, clearTimeout, localStorage: { setItem() {} }
  });
  async function snapshot() {
    return {
      pages: clone(Array.from(state.pages)), settings: clone(state.settings),
      blobs: await Promise.all(Array.from(state.blobs, async ([id, rec]) => [id, { ...rec, blob: { type: rec.blob.type, bytes: Buffer.from(await rec.blob.arrayBuffer()).toString('base64') } }]))
    };
  }
  return { ZN, S, state, commits, decoded, snapshot };
}

async function mustPreserve(h, data, mode = 'replace') {
  const before = await h.snapshot();
  await assert.rejects(h.ZN.settings.importData(data, mode));
  assert.equal(h.commits.length, 0, 'Incomplete backups must reject before the destructive transaction');
  assert.deepEqual(await h.snapshot(), before, 'Notes, image bytes and source-folder settings remain intact');
}

for (const [label, page] of [['note', note()], ['legacy note', note('newnote', 'img')], ['board', board()]]) {
  test('replacement rejects a missing ' + label + ' photo before changing the notebook', async () => {
    await mustPreserve(harness(), backup([page]));
  });
  test('replacement restores a valid ' + label + ' photo and reference', async () => {
    const h = harness();
    await h.ZN.settings.importData(backup([page], [photo()]), 'replace');
    assert.equal(h.commits.length, 1);
    assert.equal(h.state.pages.has(page.id), true);
    assert.equal(h.state.pages.has('keepnote'), false);
    assert.deepEqual(Buffer.from(await h.state.blobs.get('photo1').blob.arrayBuffer()), pngBytes);
  });
}

for (const [label, image] of [
  ['malformed data URL', photo('photo1', { data: 'not an image URL' })],
  ['wrong MIME', photo('photo1', { mime: 'text/plain', data: dataURL('text/plain', 'not a picture') })],
  ['empty image bytes', photo('photo1', { data: 'data:image/png;base64,' })],
  ['undecodable image bytes', photo('photo1', { data: dataURL('image/png', 'not a PNG'), w: 100, h: 200 })]
]) {
  test('replacement rejects ' + label + ' referenced by notes and boards', async () => {
    for (const page of [note(), board()]) await mustPreserve(harness(), backup([page], [image]));
  });
}

test('intentional deleted-image placeholders restore for ordinary and legacy note images and boards', async () => {
  for (const page of [note(), note('newnote', 'img'), board()]) {
    const h = harness();
    await h.ZN.settings.importData(backup([page], [], { tomb: { 'i:photo1': 600 }, style: {} }), 'replace');
    assert.equal(h.commits.length, 1);
    assert.equal(h.state.pages.has(page.id), true);
    assert.equal(h.state.blobs.has('photo1'), false);
    assert.equal(h.state.settings.tomb['i:photo1'], 600);
  }
});

test('invalid deletion timestamps cannot disguise a missing photo', async () => {
  for (const value of [0, -1, NaN, Infinity, 'deleted']) {
    await mustPreserve(harness(), backup([note()], [], { tomb: { 'i:photo1': value }, style: {} }));
  }
});

test('an empty image source is rejected because no deleted-image ID can prove intent', async () => {
  const emptyBoard = board();
  emptyBoard.content.items[0].src = '';
  for (const page of [note('empty', 'image', ''), note('legacyempty', 'img', ''), emptyBoard]) {
    await mustPreserve(harness(), backup([page]));
  }
});

test('a deletion marker cannot excuse corrupt bytes still present for a referenced photo', async () => {
  for (const page of [note(), board()]) {
    await mustPreserve(harness(), backup([page], [photo('photo1', { data: dataURL('image/png', 'corrupt photo') })], { tomb: { 'i:photo1': 600 }, style: {} }));
  }
});

test('replacement cannot use a current local image or local deletion marker to fill a backup gap', async () => {
  const local = { id: 'photo1', kind: 'image', mime: 'image/png', blob: png(), created: 100, mod: 200 };
  await mustPreserve(harness({ blobs: [local] }), backup([note()]));
  await mustPreserve(harness({ tomb: { 'i:photo1': 600 } }), backup([board()]));
});

test('merge can use a valid existing photo without requiring duplicate backup bytes', async () => {
  for (const memoryOnly of [false, true]) {
    const h = harness({ memoryOnly, blobs: [{ id: 'photo1', kind: 'image', mime: 'image/png', blob: png(), created: 100, mod: 200 }] });
    await h.ZN.settings.importData(backup([note(), board()]), 'merge');
    assert.equal(h.commits.length, 1);
    assert.equal(h.state.pages.size, 3);
    assert.equal(h.state.pages.get('keepnote').title, 'Keep existing text');
    assert.deepEqual(Buffer.from(await h.state.blobs.get('photo1').blob.arrayBuffer()), pngBytes);
    assert.equal(h.state.settings.sourceFolderPath, 'C:\\Notebook on this PC');
  }
});

test('merge rejects unreadable local bytes used by an incoming page', async () => {
  const h = harness({ blobs: [{ id: 'photo1', kind: 'image', mime: 'image/png', blob: new Blob(['corrupt'], { type: 'image/png' }), created: 100 }] });
  await mustPreserve(h, backup([note()]), 'merge');
});

test('merge preserves an intentional existing deleted-photo placeholder', async () => {
  const h = harness({ tomb: { 'i:photo1': 600 } });
  await h.ZN.settings.importData(backup([note()]), 'merge');
  assert.equal(h.commits.length, 1);
  assert.equal(h.state.pages.has('newnote'), true);
  assert.equal(h.state.settings.tomb['i:photo1'], 600);
});

test('merge carries incoming deleted-photo markers forward so later backups remain restorable', async () => {
  const h = harness();
  await h.ZN.settings.importData(backup([note()], [], { tomb: { 'i:photo1': 600 }, style: {} }), 'merge');
  assert.equal(h.commits.length, 1);
  assert.equal(h.state.pages.has('newnote'), true);
  assert.equal(h.state.settings.tomb['i:photo1'], 600);
  assert.equal(h.state.settings.sourceFolderPath, 'C:\\Notebook on this PC');
  assert.equal(h.state.settings.style.paper, 'cream');
});

test('replacement validates photos on trashed pages because users can restore those pages', async () => {
  for (const page of [note(), board()]) await mustPreserve(harness(), backup([{ ...page, trashed: 400 }]));
});

test('merge ignores missing photos on older pages that will not be imported', async () => {
  const newer = { ...note(), updated: 900, mod: 900, content: { blocks: [{ id: 'text1', t: 'p', html: 'Newer local content' }] } };
  const h = harness({ pages: [newer] });
  const result = await h.ZN.settings.importData(backup([note()]), 'merge');
  assert.equal(result.pages, 0);
  assert.deepEqual(h.state.pages.get('newnote'), newer);
});

test('merge never replaces a retained page photo with newer corrupt backup bytes', async () => {
  const retained = { ...note(), updated: 900, mod: 900, title: 'Keep my newer page' };
  const h = harness({ pages: [retained], blobs: [{ id: 'photo1', kind: 'image', mime: 'image/png', blob: png(), created: 100, mod: 200 }] });
  const before = await h.snapshot();
  let rejected = false;
  try {
    await h.ZN.settings.importData(backup([note()], [photo('photo1', { mod: 800, data: dataURL('image/png', 'corrupt replacement') })]), 'merge');
  } catch (error) { rejected = true; }
  assert.deepEqual(h.state.pages.get('newnote'), retained);
  assert.deepEqual(Buffer.from(await h.state.blobs.get('photo1').blob.arrayBuffer()), pngBytes);
  assert.equal(h.state.blobs.get('photo1').mod, 200);
  if (rejected) {
    assert.equal(h.commits.length, 0);
    assert.deepEqual(await h.snapshot(), before);
  }
});

test('the PDF fixture is accepted as a valid budget receipt', async () => {
  const h = harness();
  await h.ZN.settings.importData(backup([budget()], [photo('photo1', { kind: 'attachment', mime: 'application/pdf', data: dataURL('application/pdf', pdfBytes) })]), 'replace');
  assert.equal(h.commits.length, 1);
  assert.equal(h.state.blobs.get('photo1').mime, 'application/pdf');
  assert.deepEqual(Buffer.from(await h.state.blobs.get('photo1').blob.arrayBuffer()), pdfBytes);
});

test('duplicate image IDs cannot reuse validation from different image bytes', async () => {
  const image = photo('photo1', { mod: 100 });
  const receipt = photo('photo1', { kind: 'attachment', mime: 'application/pdf', mod: 200, data: dataURL('application/pdf', pdfBytes) });
  for (const images of [[image, receipt], [receipt, image]]) {
    for (const mode of ['replace', 'merge']) await mustPreserve(harness(), backup([note()], images), mode);
  }
});

for (const [label, page] of [['note', note()], ['legacy note', note('newnote', 'img')], ['board', board()]]) {
  for (const trashed of [false, true]) {
    test('merge rejects a PDF that would replace a retained ' + (trashed ? 'trashed ' : '') + label + ' photo', async () => {
      for (const pages of [[], [page]]) {
        const retained = { ...page, updated: 900, mod: 900, trashed: trashed ? 700 : 0 };
        const h = harness({ pages: [retained], blobs: [{ id: 'photo1', kind: 'image', mime: 'image/png', blob: png(), created: 100, mod: 200 }] });
        await mustPreserve(h, backup(pages, [photo('photo1', { kind: 'attachment', mime: 'application/pdf', mod: 800, data: dataURL('application/pdf', pdfBytes) })]), 'merge');
      }
    });
  }
}

test('merge rejects an ordinary image that would replace a retained budget receipt', async () => {
  for (const pages of [[], [budget()]]) {
    const retained = { ...budget(), updated: 900, mod: 900 };
    const h = harness({ pages: [retained], blobs: [{ id: 'photo1', kind: 'attachment', mime: 'application/pdf', blob: new Blob([pdfBytes], { type: 'application/pdf' }), created: 100, mod: 200 }] });
    await mustPreserve(h, backup(pages, [photo('photo1', { mod: 800 })]), 'merge');
  }
});

test('receipt references remain strict even with an intentional deleted-image marker', async () => {
  await mustPreserve(harness(), backup([budget()], [], { tomb: { 'i:photo1': 600 }, style: {} }));
  await mustPreserve(harness(), backup([budget()], [photo()], { tomb: { 'i:photo1': 600 }, style: {} }));
  const h = harness();
  await h.ZN.settings.importData(backup([budget()], [photo('photo1', { kind: 'attachment' })]), 'replace');
  assert.equal(h.state.blobs.get('photo1').kind, 'attachment');
});

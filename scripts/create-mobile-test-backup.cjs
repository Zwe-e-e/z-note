'use strict';

// Synthetic data only. Requiring this module creates no files; the CLI requires
// an explicit destination and refuses to replace an existing file by default.
const fs = require('node:fs');
const path = require('node:path');
const created = Date.UTC(2026, 11, 1, 8);
const modified = created + 60000;
const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';

function receiptPDF() {
  const stream = 'BT\n/F1 18 Tf\n40 165 Td\n(Z Note mobile test receipt) Tj\n/F1 12 Tf\n0 -35 Td\n(TEST ONLY - Supplies - SGD 12.50) Tj\n0 -25 Td\n(Synthetic document. No real payment.) Tj\nET\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 220] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + 'endstream'
  ];
  let text = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(text));
    text += (i + 1) + ' 0 obj\n' + objects[i] + '\nendobj\n';
  }
  const start = Buffer.byteLength(text);
  text += 'xref\n0 ' + offsets.length + '\n0000000000 65535 f \n';
  text += offsets.slice(1).map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('');
  text += 'trailer\n<< /Size ' + offsets.length + ' /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF\n';
  return Buffer.from(text);
}

function createBackup() {
  const page = (id, type, title, order, content) => ({ id, type, title, parentId: 'mobilebook01', order,
    created, updated: created, mod: modified, fav: false, tags: ['synthetic-mobile-test'], trashed: 0, content });
  const task = (id, text, priority, done = false) => ({ id, text, priority, pri: priority === 'A' ? 1 : 0,
    done, due: null, created, doneAt: done ? modified : 0, note: 'Synthetic test task; no real work is recorded.' });
  return {
    app: 'znote', version: 1, exported: modified,
    settings: { seeded: true, tomb: {}, style: { paper: 'cream' }, taskLayout: 'columns' },
    pages: [
      { ...page('mobilebook01', 'notebook', 'Z Note Mobile Test - Synthetic', 0, {}), parentId: null, color: 'blue', icon: 'i:book' },
      { ...page('mobilenote01', 'note', '01 - TEST - Formatted note and photo', 0, { blocks: [
        { id: 'mobileheading01', t: 'h1', html: 'Mobile backup and sync test' },
        { id: 'mobiletext01', t: 'p', html: '<strong>Bold test</strong> and <em>italic test</em>.<br>Unicode: မြန်မာ 🌱' },
        { id: 'mobilephotoBlock01', t: 'image', src: 'mobilephoto01', w: 160, cap: 'TEST photo: solid red square (shared with board)' }
      ] }), fav: true },
      page('mobiletasks01', 'todo', '02 - TEST - A B C tasks', 1, { tasks: [
        task('mobiletaska01', 'TEST A - Sync from phone to PC', 'A'),
        task('mobiletaskb01', 'TEST B - Open photo and receipt', 'B'),
        task('mobiletaskc01', 'TEST C - Move board sticky', 'C'),
        task('mobiletaskdone01', 'TEST DONE - Fixture created', 'B', true)
      ] }),
      page('mobileboard01', 'board', '03 - TEST - Board and shared photo', 2, { view: { x: 0, y: 0, k: 1 }, items: [
        { id: 'mobilesticky01', kind: 'sticky', x: 40, y: 40, w: 220, h: 150, text: 'TEST - Move this yellow sticky', color: 'yellow' },
        { id: 'mobileboardphoto01', kind: 'image', x: 300, y: 40, w: 160, h: 160, src: 'mobilephoto01' }
      ] }),
      page('mobilebudget01', 'budget', '04 - TEST - Budget (SGD)', 3, {
        currency: 'SGD', periodMode: 'project', projectPeriod: { start: '2026-12-01', end: '2026-12-31' },
        budgets: { '2026-12': 10000 }, periodBudgets: {
          'project:2026-12-01:2026-12-31': 10000, 'year:2026': 10000, 'week:2026-11-30': 10000
        }, expenses: [
          { id: 'mobileexpense01', date: '2026-12-03', description: 'TEST - Stationery', category: 'Supplies', amount: 1250,
            note: 'Synthetic SGD 12.50 receipt attached.', attachments: ['mobilereceipt01'] },
          { id: 'mobileexpense02', date: '2026-12-02', description: 'TEST - Bus fare', category: 'Travel', amount: 750,
            note: 'Synthetic expense without a receipt.', attachments: [] }
        ]
      })
    ],
    images: [
      { id: 'mobilephoto01', kind: 'image', mime: 'image/png', name: 'TEST-red-square.png', w: 1, h: 1,
        created, mod: modified, data: 'data:image/png;base64,' + pngBase64 },
      { id: 'mobilereceipt01', kind: 'attachment', mime: 'application/pdf', name: 'TEST-receipt-SGD-12.50.pdf', w: 0, h: 0,
        created, mod: modified + 1000, data: 'data:application/pdf;base64,' + receiptPDF().toString('base64') }
    ]
  };
}

function writeBackup(output, overwrite = false) {
  if (typeof output !== 'string' || !output.trim()) throw new Error('An explicit output filename is required.');
  const destination = path.resolve(output);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, JSON.stringify(createBackup(), null, 2) + '\n', { flag: overwrite ? 'w' : 'wx' });
  return destination;
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2), overwrite = args.includes('--overwrite');
    const positional = args.filter(arg => arg !== '--overwrite');
    if (positional.length !== 1 || args.some(arg => arg.startsWith('--') && arg !== '--overwrite')) {
      throw new Error('Usage: node scripts/create-mobile-test-backup.cjs <output.json> [--overwrite]');
    }
    console.log('Created synthetic mobile test backup: ' + writeBackup(positional[0], overwrite));
  } catch (error) {
    console.error(error.code === 'EEXIST' ? 'The destination already exists. Choose another filename, or explicitly pass --overwrite.' : error.message);
    process.exitCode = 1;
  }
}

module.exports = { createBackup, writeBackup };

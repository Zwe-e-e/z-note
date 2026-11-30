'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const source = fs.readFileSync(path.join(__dirname, '../app/js/ai-commands.js'), 'utf8');
const copy = x => JSON.parse(JSON.stringify(x));

function harness(saved) {
  const h = { otherWindow: false, syncBusy: false, pauseDepth: 0, update: {}, active: true,
    checkpoints: 0, events: [], touched: [], prepareCount: 0, serial: 0 };
  const initial = saved || [
    { id: 'book1', type: 'notebook', title: 'Work', parentId: null },
    { id: 'book2', type: 'notebook', title: 'Private', parentId: null },
    { id: 'list1', type: 'todo', title: 'Project tasks', parentId: 'book1', content: { tasks: [
      { id: 'task1', text: 'Build the viewer', done: false, pri: 0, due: null, note: 'Original detail', created: 1, doneAt: 0 }
    ], hideDone: true } },
    { id: 'list2', type: 'todo', title: 'Read-only list', parentId: 'book1', content: { tasks: [] } },
    { id: 'secret', type: 'todo', title: 'Secret tasks', parentId: 'book2', content: { tasks: [{ id: 'secretTask', text: 'Unshared phrase' }] } },
    { id: 'note1', type: 'note', title: 'Design note', parentId: 'book1', content: { blocks: [{ html: '<b>Viewer</b> design' }] } }
  ];
  const pages = new Map(copy(initial).map(p => [p.id, p]));
  const store = {
    pages, memoryOnly: false,
    get: id => pages.get(id),
    isLive(p) { return !!p && !p.trashed && (!p.parentId || this.isLive(pages.get(p.parentId))); },
    live(type) { return [...pages.values()].filter(p => this.isLive(p) && (!type || p.type === type)); },
    notebooks() { return this.live('notebook'); },
    notebookOf(id) { let p = pages.get(id); while (p && p.parentId) p = pages.get(p.parentId); return p && p.type === 'notebook' ? p : null; },
    touch(id) { h.touched.push(id); pages.get(id).updated = Date.now(); },
    emit(name, arg) { h.events.push({ name, arg }); },
    async checkpoint() {
      h.checkpoints++;
      if (h.checkpointHook) await h.checkpointHook(h.checkpoints);
      if (h.failAt === h.checkpoints) throw new Error('Disk full');
      h.saved = copy([...pages.values()]);
    },
    async otherWindowsOpen() { if (h.otherHook) await h.otherHook(); return h.otherWindow; }
  };
  const ZN = {
    store,
    util: { text: html => String(html).replace(/<[^>]*>/g, ''), uid: () => 'new' + (++h.serial) },
    tasks: {
      priorityOf: t => ['A', 'B', 'C'].includes(t.priority) ? t.priority : t.pri ? 'A' : 'B',
      setPriority(t, p) { t.priority = p; t.pri = p === 'A' ? 1 : 0; },
      newTask(text, extra) { const t = Object.assign({ id: 'new' + (++h.serial), text, done: false, pri: 0, due: null, note: '', created: Date.now(), doneAt: 0 }, extra); this.setPriority(t, this.priorityOf(t)); return t; }
    },
    shell: { view: () => ({ async prepareExport() { h.prepareCount++; if (h.prepareHook) await h.prepareHook(); } }) },
    sync: {
      activity: () => ({ busy: h.syncBusy, paused: h.pauseDepth > 0, pauseDepth: h.pauseDepth }),
      async pause() { h.pauseDepth++; if (h.pauseHook) await h.pauseHook(); },
      resume() { h.pauseDepth--; }
    },
    updateNative: { state: () => h.update }
  };
  const context = { ZN, crypto: webcrypto, TextEncoder, Uint8Array, console, Date, setTimeout, clearTimeout,
    document: { querySelector: () => h.draft ? { value: h.draft } : null } };
  context.window = context;
  vm.runInNewContext(source, context, { filename: 'ai-commands.js' });
  Object.assign(h, { ZN, engine: ZN.aiCommands, store, pages,
    permissions: { notebookIds: ['book1'], writeListIds: ['list1'], workLogListId: null, isActive: () => h.active } });
  h.call = (name, args = {}, permissions = h.permissions) => h.engine.execute(name, args, permissions);
  h.task = () => pages.get('list1').content.tasks[0];
  return h;
}

test('reads only shared notebooks and returns plain note text', async () => {
  const h = harness();
  assert.deepEqual(copy(await h.call('list_notebooks')), { notebooks: [{ id: 'book1', title: 'Work' }] });
  const lists = await h.call('list_todo_lists');
  assert.equal(lists.lists.length, 2);
  assert.equal(lists.lists[0].canWrite, true);
  assert.equal(lists.lists[1].canWrite, false);
  const note = await h.call('read_note', { pageId: 'note1' });
  assert.equal(note.text, 'Viewer design');
  assert.equal((await h.call('search_notes', { query: 'viewer' })).results.length, 2);
  assert.equal((await h.call('search_notes', { query: 'unshared' })).results.length, 0);
  await assert.rejects(h.call('read_note', { pageId: 'secret' }), /outside/);
  assert.equal(h.touched.length, 0);
});

test('search limits and note output limits are explicit', async () => {
  const h = harness();
  assert.equal((await h.call('search_notes', { query: 'viewer', limit: 1 })).truncated, true);
  await assert.rejects(h.call('search_notes', { query: '', limit: 1 }), /Invalid/);
  await assert.rejects(h.call('search_notes', { query: 'x', limit: 0 }), /limit/);
  h.pages.get('note1').content.blocks[0].html = 'x'.repeat(65000);
  const note = await h.call('read_note', { pageId: 'note1' });
  assert.equal(note.text.length, 64000);
  assert.equal(note.truncated, true);
});

test('task revisions are canonical SHA-256 and preserve legacy priority', async () => {
  const h = harness(); h.task().pri = 1;
  const t = (await h.call('list_tasks', { listId: 'list1' })).tasks[0];
  assert.match(t.revision, /^[a-f0-9]{64}$/);
  assert.equal(t.priority, 'A');
  assert.equal(h.task().priority, undefined);
  assert.equal(await h.engine.revision({ a: 1, b: 2 }), await h.engine.revision({ b: 2, a: 1 }));
});

test('create is durable, visible, and idempotent after browser reload', async () => {
  const h = harness();
  const args = { listId: 'list1', text: 'New task', priority: 'C', due: '2026-12-01', operationId: 'create-0001' };
  const result = await h.call('create_task', args);
  assert.equal(result.saved, true); assert.equal(result.replayed, false);
  assert.equal(result.task.priority, 'C'); assert.equal(result.task.done, false);
  assert.equal(h.prepareCount, 1); assert.equal(h.pauseDepth, 0);
  assert.ok(h.events.some(e => e.name === 'external'));
  const reopened = harness(h.saved);
  const replay = await reopened.call('create_task', args);
  assert.equal(replay.replayed, true);
  assert.equal(reopened.pages.get('list1').content.tasks.length, 2);
  await assert.rejects(reopened.call('create_task', { ...args, text: 'Different task' }), /different change/);
});

test('record completed work requires chosen list and creates a checked task', async () => {
  const h = harness();
  const args = { project: 'Z Note', summary: 'Published the release', details: 'Verified ZIP checksums', source: 'codex://example', operationId: 'complete-0001' };
  await assert.rejects(h.call('record_completed_work', args), /Ask the user/);
  const r = await h.call('record_completed_work', { ...args, listId: 'list1' });
  assert.equal(r.task.done, true); assert.ok(r.task.doneAt > 0);
  assert.equal(r.task.text, args.summary); assert.match(r.task.note, /Project: Z Note/);
  assert.match(r.task.note, /Verified ZIP checksums/); assert.match(r.task.note, /Source: codex:/);
  assert.equal(h.pages.get('list1').content.hideDone, false);
});

test('explicit work list can differ from optional default but must be writable', async () => {
  const h = harness(); h.permissions.workLogListId = 'list2';
  const args = { project: 'Demo', summary: 'Completed item', operationId: 'complete-0002' };
  await assert.rejects(h.call('record_completed_work', args), /not allowed/);
  const r = await h.call('record_completed_work', { ...args, listId: 'list1' });
  assert.equal(r.listId, 'list1');
});

test('write permission never grants notebook read or write implicitly', async () => {
  const h = harness(); h.permissions.writeListIds.push('secret');
  await assert.rejects(h.call('create_task', { listId: 'secret', text: 'No', operationId: 'scope-0001' }), /outside/);
  await assert.rejects(h.call('create_task', { listId: 'list2', text: 'No', operationId: 'scope-0002' }), /not allowed/);
  assert.equal(h.touched.length, 0);
});

test('update checks revision, preserves fields, marks done and can reopen', async () => {
  const h = harness(), original = copy(h.task());
  const revision = (await h.call('list_tasks', { listId: 'list1' })).tasks[0].revision;
  const r = await h.call('update_task', { listId: 'list1', taskId: 'task1', expectedRevision: revision, done: true, operationId: 'update-0001' });
  assert.equal(r.task.done, true); assert.ok(r.task.doneAt > 0);
  assert.equal(h.task().text, original.text); assert.equal(h.task().note, original.note);
  const r2 = await h.call('update_task', { listId: 'list1', taskId: 'task1', expectedRevision: r.task.revision, done: false, priority: 'A', operationId: 'update-0002' });
  assert.equal(r2.task.done, false); assert.equal(r2.task.doneAt, 0); assert.equal(h.task().pri, 1);
  await assert.rejects(h.call('update_task', { listId: 'list1', taskId: 'task1', expectedRevision: revision, text: 'Stale overwrite', operationId: 'update-0003' }), /changed since/);
});

test('mutation during write preflight invalidates the expected revision', async () => {
  const h = harness(), rev = await h.engine.revision(h.task());
  h.checkpointHook = () => { h.task().text = 'User changed this'; };
  await assert.rejects(h.call('update_task', { listId: 'list1', taskId: 'task1', expectedRevision: rev, done: true, operationId: 'race-0001' }), /changed since/);
  assert.equal(h.task().done, false); assert.equal(h.task().text, 'User changed this');
});

test('revoking the connection during preflight stops the write', async () => {
  const h = harness(); h.otherHook = () => { h.active = false; };
  await assert.rejects(h.call('create_task', { listId: 'list1', text: 'No', operationId: 'expire-001' }), /ended|expired/);
  assert.equal(h.touched.length, 0);
});

test('revoking list access during pause stops the write', async () => {
  const h = harness(); h.pauseHook = () => { h.permissions.writeListIds = []; };
  await assert.rejects(h.call('create_task', { listId: 'list1', text: 'No', operationId: 'revoke-001' }), /not allowed/);
  assert.equal(h.touched.length, 0); assert.equal(h.pauseDepth, 0);
});

test('memory-only, other windows, sync and update states reject writes', async () => {
  for (const setup of [
    h => { h.store.memoryOnly = true; }, h => { h.otherWindow = true; },
    h => { h.syncBusy = true; }, h => { h.pauseDepth = 1; },
    h => { h.update.busy = true; }, h => { h.update.installAttempted = true; }
  ]) {
    const h = harness(); setup(h);
    await assert.rejects(h.call('create_task', { listId: 'list1', text: 'No', operationId: 'blocked-001' }));
    assert.equal(h.touched.length, 0);
  }
});

test('an update pause beginning after preflight stops the write and preserves its pause', async () => {
  const h = harness(); h.pauseHook = () => { h.pauseDepth++; };
  await assert.rejects(h.call('create_task', { listId: 'list1', text: 'No', operationId: 'blocked-002' }), /paused/);
  assert.equal(h.touched.length, 0); assert.equal(h.pauseDepth, 1);
});

test('failed durable save reports uncertainty and same-ID retry does not duplicate', async () => {
  const h = harness(); h.failAt = 2;
  const args = { listId: 'list1', text: 'Keep this once', operationId: 'durable-001' };
  await assert.rejects(h.call('create_task', args), /saving could not be confirmed/);
  assert.equal(h.pages.get('list1').content.tasks.length, 2); assert.equal(h.pauseDepth, 0);
  h.failAt = 0;
  const retry = await h.call('create_task', args);
  assert.equal(retry.replayed, true); assert.equal(h.pages.get('list1').content.tasks.length, 2);
});

test('undo restores task content and prevents replaying an undone operation', async () => {
  const h = harness(), original = copy(h.pages.get('list1').content.tasks);
  const args = { listId: 'list1', text: 'Undo me', operationId: 'undo-0001' };
  await h.call('create_task', args);
  assert.equal(h.engine.hasUndo(), true);
  assert.equal((await h.engine.undoLast()).saved, true);
  assert.deepEqual(copy(h.pages.get('list1').content.tasks), original);
  assert.equal(h.engine.hasUndo(), false);
  const reopened = harness(h.saved);
  await assert.rejects(reopened.call('create_task', args), /undone/);
});

test('undo refuses to overwrite newer manual task changes', async () => {
  const h = harness();
  await h.call('create_task', { listId: 'list1', text: 'AI task', operationId: 'undo-0002' });
  h.task().note = 'New user note';
  await assert.rejects(h.engine.undoLast(), /changed after/);
  assert.equal(h.task().note, 'New user note'); assert.equal(h.pages.get('list1').content.tasks.length, 2);
});

test('retry after user removes a previously created task does not recreate it', async () => {
  const h = harness(), args = { listId: 'list1', text: 'Remove later', operationId: 'remove-001' };
  await h.call('create_task', args); h.pages.get('list1').content.tasks.pop();
  await assert.rejects(h.call('create_task', args), /removed or moved/);
  assert.equal(h.pages.get('list1').content.tasks.length, 1);
});

test('invalid fields, dates, identifiers and payloads fail before mutation', async () => {
  const h = harness();
  for (const patch of [{ operationId: '../bad' }, { text: '' }, { text: 'x'.repeat(4001) }, { priority: 'D' },
    { due: '2026-02-30' }, { due: 'tomorrow' }, { arbitrary: 'value' }]) {
    await assert.rejects(h.call('create_task', { listId: 'list1', text: 'Task', operationId: 'valid-001', ...patch }));
  }
  await assert.rejects(h.call('unknown', {}));
  await assert.rejects(h.call('list_notebooks', []));
  assert.equal(h.touched.length, 0);
});

test('concurrent duplicate requests serialize into one task', async () => {
  const h = harness(), args = { listId: 'list1', text: 'Only once', operationId: 'parallel-001' };
  const results = await Promise.all([h.call('create_task', args), h.call('create_task', args)]);
  assert.equal(results[0].replayed, false); assert.equal(results[1].replayed, true);
  assert.equal(h.pages.get('list1').content.tasks.length, 2);
});

test('full AI history stops new writes instead of forgetting idempotency keys', async () => {
  const h = harness(); h.pages.get('list1').content.aiOperations = Array.from({ length: 2000 }, (_, i) => ({ id: 'old-' + i }));
  await assert.rejects(h.call('create_task', { listId: 'list1', text: 'Too many', operationId: 'history-001' }), /history limit/);
  assert.equal(h.touched.length, 0);
});

test('list_tasks filters completed tasks and reports truncated large lists', async () => {
  const h = harness(); h.pages.get('list1').content.tasks = Array.from({ length: 501 }, (_, i) => ({ id: 'task' + i, text: 'Item ' + i, done: i === 0 }));
  const r = await h.call('list_tasks', { listId: 'list1', limit: 500 });
  assert.equal(r.tasks.length, 500); assert.equal(r.truncated, true);
  assert.equal(r.nextOffset, 500);
  const last = await h.call('list_tasks', { listId: 'list1', offset: r.nextOffset });
  assert.equal(last.tasks.length, 1); assert.equal(last.nextOffset, null);
  const pending = await h.call('list_tasks', { listId: 'list1', includeDone: false, limit: 500 });
  assert.equal(pending.tasks.length, 500); assert.equal(pending.truncated, false);
  assert.ok(pending.tasks.every(t => !t.done));
});

test('large task notes produce bounded pages with a continuation offset', async () => {
  const h = harness(); h.pages.get('list1').content.tasks = Array.from({ length: 100 }, (_, i) => ({ id: 'task' + i, text: 'Item ' + i, note: 'x'.repeat(16000) }));
  const r = await h.call('list_tasks', { listId: 'list1' });
  assert.ok(JSON.stringify(r).length < 513000);
  assert.equal(r.nextOffset, r.tasks.length);
  assert.equal(r.truncated, true);
});

test('request expiry after mutation still returns an honest durable result', async () => {
  const h = harness(); h.checkpointHook = n => { if (n === 2) h.active = false; };
  const r = await h.call('create_task', { listId: 'list1', text: 'Committed before expiry', operationId: 'expiry-002' });
  assert.equal(r.saved, true); assert.equal(h.pages.get('list1').content.tasks.length, 2);
});

test('unsubmitted task input is protected from AI-triggered view refresh', async () => {
  const h = harness(); h.draft = 'Typing a new task';
  await assert.rejects(h.call('create_task', { listId: 'list1', text: 'AI task', operationId: 'draft-0001' }), /Finish adding/);
  assert.equal(h.touched.length, 0);
  assert.equal((await h.call('list_tasks', { listId: 'list1' })).tasks.length, 1);
});

test('real store saves AI tasks and replay metadata while preserving source-folder metadata', async () => {
  const fixture = harness();
  const data = { pages: new Map(copy([...fixture.pages.values()]).map(p => [p.id, p])), meta: new Map([
    ['settings', { seeded: true, tomb: {}, recent: [], style: {}, name: 'Fixture' }],
    ['syncLocation', { handle: 'fixture folder handle', direct: true }]
  ]), blobs: new Map() };
  const timers = new Map(); let seq = 0;
  const ZN = {
    util: fixture.ZN.util, tasks: fixture.ZN.tasks, shell: fixture.ZN.shell, sync: fixture.ZN.sync,
    db: {
      async all(store) { return copy([...data[store].values()]); },
      async get(store, key) { const value = data[store].get(key); return value === undefined ? undefined : copy(value); },
      async put(store, value, key = value.id) { data[store].set(key, copy(value)); },
      async batch(store, puts, dels) { for (const id of dels || []) data[store].delete(id); for (const p of puts || []) data[store].set(p.id, copy(p)); }
    }
  };
  const context = { ZN, crypto: webcrypto, TextEncoder, Uint8Array, console, Date,
    document: { addEventListener() {}, querySelector() { return null; } }, navigator: {}, addEventListener() {},
    setTimeout(fn) { timers.set(++seq, fn); return seq; }, clearTimeout(id) { timers.delete(id); } };
  context.window = context;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/js/store.js'), 'utf8'), context);
  await ZN.store.init();
  vm.runInNewContext(source, context);
  const args = { listId: 'list1', project: 'Fixture project', summary: 'Completed work', operationId: 'realstore-001' };
  const result = await ZN.aiCommands.execute('record_completed_work', args, fixture.permissions);
  const page = data.pages.get('list1');
  assert.equal(page.content.tasks.at(-1).done, true);
  assert.equal(page.content.aiOperations.at(-1).id, args.operationId);
  assert.ok(page.mod > 0);
  assert.deepEqual(data.meta.get('syncLocation'), { handle: 'fixture folder handle', direct: true });
  assert.equal((await ZN.aiCommands.execute('record_completed_work', args, fixture.permissions)).task.id, result.task.id);
  assert.equal(data.pages.get('list1').content.tasks.length, 2);
});

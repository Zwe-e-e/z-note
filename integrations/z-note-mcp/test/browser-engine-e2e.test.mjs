import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const copy = x => JSON.parse(JSON.stringify(x));
async function browserFixture() {
  const state = { serial: 0, paused: 0, saves: 0, events: [] };
  const pages = new Map([
    { id: 'book', type: 'notebook', title: 'Synthetic project', parentId: null },
    { id: 'private', type: 'notebook', title: 'Synthetic private', parentId: null },
    { id: 'todo', type: 'todo', title: 'Chosen task list', parentId: 'book', content: { tasks: [], hideDone: true } },
    { id: 'read-only', type: 'todo', title: 'Unwritable list', parentId: 'book', content: { tasks: [] } },
    { id: 'note', type: 'note', title: 'Synthetic plan', parentId: 'book', content: { blocks: [{ html: '<p>Build the synthetic viewer.</p>' }] } },
    { id: 'hidden', type: 'note', title: 'Not shared', parentId: 'private', content: { blocks: [{ html: 'Unshared-test-phrase' }] } }
  ].map(p => [p.id, p]));
  const store = {
    pages, memoryOnly: false, get: id => pages.get(id),
    isLive(p) { return !!p && !p.trashed && (!p.parentId || this.isLive(pages.get(p.parentId))); },
    live(type) { return [...pages.values()].filter(p => this.isLive(p) && (!type || p.type === type)); },
    notebooks() { return this.live('notebook'); },
    notebookOf(id) { let p = pages.get(id); while (p?.parentId) p = pages.get(p.parentId); return p?.type === 'notebook' ? p : null; },
    touch(id) { pages.get(id).mod = Date.now(); }, emit(name, args) { state.events.push({ name, args }); },
    async checkpoint() { state.saves++; state.saved = copy([...pages.values()]); },
    async otherWindowsOpen() { return false; }
  };
  const ZN = {
    store, util: { text: html => String(html).replace(/<[^>]*>/g, ''), uid: () => 'synthetic-' + (++state.serial) },
    tasks: {
      priorityOf: t => ['A','B','C'].includes(t.priority) ? t.priority : t.pri ? 'A' : 'B',
      setPriority(t,p) { t.priority = p; t.pri = p === 'A' ? 1 : 0; },
      newTask(text, extra) { const task = { id: 'synthetic-' + (++state.serial), text, done: false, pri: 0, due: null, note: '', created: Date.now(), doneAt: 0, ...extra }; this.setPriority(task, this.priorityOf(task)); return task; }
    },
    shell: { view: () => ({ async prepareExport() {} }) },
    sync: { activity: () => ({ busy: false, paused: state.paused > 0, pauseDepth: state.paused }), async pause() { state.paused++; }, resume() { state.paused--; } },
    updateNative: { state: () => ({}) }
  };
  const local = new Map();
  const context = { ZN, crypto: webcrypto, TextEncoder, Uint8Array, console, Date, setTimeout, clearTimeout, AbortController, AbortSignal,
    location: { protocol: 'file:', pathname: '/synthetic/Z%20Note.html' },
    document: { querySelector: () => null }, addEventListener() {},
    localStorage: { setItem: (k,v) => local.set(k,v), getItem: k => local.get(k) || null, removeItem: k => local.delete(k) },
    fetch: (url, options) => {
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/bridge\//, 'browser transport must only call the loopback bridge');
      return fetch(url, { ...options, headers: { ...options.headers, Origin: 'null' } });
    }
  };
  context.window = context;
  for (const file of ['ai-commands.js', 'ai.js']) vm.runInNewContext(await readFile(path.join(root, '../../app/js', file), 'utf8'), context, { filename: file });
  ZN.ai.init(); return { ZN, state, pages, local };
}

test('real MCP bundle → actual browser transport → actual task engine: search, scoped writes, revisions, completion and retries', async t => {
  const fixtures = path.join(root, '.test-state'); await mkdir(fixtures, { recursive: true });
  const dir = await mkdtemp(path.join(fixtures, 'full-flow-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const probe = http.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const selectedEntry = process.env.ZNOTE_TEST_ENTRY || path.join(root, 'dist/server.mjs');
  const entry = path.isAbsolute(selectedEntry) ? selectedEntry : path.join(root, selectedEntry);
  const transport = new StdioClientTransport({ command: process.env.ZNOTE_TEST_COMMAND || process.execPath, args: [entry, '--stdio', '--port', String(port), '--state-dir', dir], stderr: 'pipe' });
  let stderr = ''; transport.stderr?.on('data', chunk => { stderr += chunk; });
  const client = new Client({ name: 'z-note-full-synthetic-flow', version: '1.0.0' });
  const browser = await browserFixture();
  t.after(async () => { await browser.ZN.ai.disconnect(); await client.close(); assert.equal(stderr, ''); });
  await client.connect(transport);
  const call = async (name, args = {}, expectError = false) => {
    const response = await client.callTool({ name, arguments: args });
    assert.equal(!!response.isError, expectError, JSON.stringify(response.content));
    return response.structuredContent || JSON.parse(response.content[0].text);
  };
  const status = await call('znote_connection_status');
  await browser.ZN.ai.connect({ pairing: status.pairing, notebookIds: ['book'], writeListIds: ['todo'] });
  assert.equal(browser.ZN.ai.state().connected, true);
  assert.deepEqual((await call('list_notebooks')).notebooks.map(n => n.id), ['book']);
  assert.equal((await call('read_note', { pageId: 'note' })).text, 'Build the synthetic viewer.');
  assert.equal((await call('search_notes', { query: 'viewer' })).results.length, 1);
  assert.equal((await call('search_notes', { query: 'Unshared-test-phrase' })).results.length, 0);
  await call('read_note', { pageId: 'hidden' }, true);
  await call('create_task', { listId: 'read-only', text: 'Denied', operationId: 'e2e-denied-001' }, true);
  assert.equal(browser.pages.get('read-only').content.tasks.length, 0);
  const createArgs = { listId: 'todo', text: 'Build the synthetic viewer', priority: 'A', operationId: 'e2e-create-001' };
  const created = await call('create_task', createArgs); assert.equal(created.saved, true); assert.equal(created.task.done, false);
  const again = await call('create_task', createArgs); assert.equal(again.replayed, true); assert.equal(again.task.id, created.task.id);
  const listed = await call('list_tasks', { listId: 'todo', includeDone: true }); assert.equal(listed.tasks.length, 1);
  const changed = await call('update_task', { listId: 'todo', taskId: created.task.id, expectedRevision: listed.tasks[0].revision, done: true, operationId: 'e2e-update-001' });
  assert.equal(changed.saved, true); assert.equal(changed.task.done, true); assert.ok(changed.task.doneAt > 0);
  await call('update_task', { listId: 'todo', taskId: created.task.id, expectedRevision: listed.tasks[0].revision, text: 'A stale overwrite', operationId: 'e2e-conflict-001' }, true);
  assert.equal(browser.pages.get('todo').content.tasks[0].text, createArgs.text);
  const workArgs = { listId: 'todo', project: 'Synthetic project', summary: 'Verified synthetic integration', details: 'Checked the MCP-to-browser path', source: 'Synthetic test only', operationId: 'e2e-complete-001' };
  const completed = await call('record_completed_work', workArgs);
  assert.equal(completed.saved, true); assert.equal(completed.task.done, true); assert.ok(completed.task.doneAt > 0);
  assert.equal(browser.pages.get('todo').content.hideDone, false);
  assert.equal((await call('record_completed_work', workArgs)).replayed, true);
  assert.equal(browser.pages.get('todo').content.tasks.length, 2);
  assert.equal(browser.state.saved.find(p => p.id === 'todo').content.tasks.filter(task => task.done).length, 2);
  assert.ok(browser.state.events.some(e => e.name === 'external'));
  assert.equal(browser.state.paused, 0);
  // Apply access immediately after a call. The prior HTTP lease must be fully released.
  await browser.ZN.ai.connect({ pairing: status.pairing, notebookIds: ['book'], writeListIds: [] });
  assert.equal(browser.ZN.ai.state().connected, true);
  const readOnlyLists = await call('list_todo_lists');
  assert.equal(readOnlyLists.lists.find(list => list.id === 'todo').canWrite, false);
  await call('create_task', { listId: 'todo', text: 'Revoked access cannot write', operationId: 'e2e-revoked-001' }, true);
  assert.equal(browser.pages.get('todo').content.tasks.length, 2);
  // The formerly shared notebook must become unreadable in the next connection.
  await browser.ZN.ai.connect({ pairing: status.pairing, notebookIds: ['private'], writeListIds: [] });
  assert.deepEqual((await call('list_notebooks')).notebooks.map(n => n.id), ['private']);
  await call('read_note', { pageId: 'note' }, true);
  assert.equal((await call('read_note', { pageId: 'hidden' })).text, 'Unshared-test-phrase');
  assert.equal((await call('search_notes', { query: 'viewer' })).results.length, 0);
  // Re-enabling the original selection restores only the explicitly chosen access.
  await browser.ZN.ai.connect({ pairing: status.pairing, notebookIds: ['book'], writeListIds: ['todo'] });
  const afterReconnect = await call('create_task', { listId: 'todo', text: 'Reconnected synthetic task', operationId: 'e2e-reconnect-001' });
  assert.equal(afterReconnect.saved, true);
  await call('read_note', { pageId: 'hidden' }, true);
  // UI disconnect immediately revokes the live permission lease; it does not delete notebook data.
  await browser.ZN.ai.disconnect(); assert.equal(browser.ZN.ai.state().connected, false);
  assert.equal(browser.pages.get('todo').content.tasks.length, 3);
});

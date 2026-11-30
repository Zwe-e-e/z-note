/* Z Note · scoped AI commands. All edits pass through the live store, never the sync files. */
(function () {
  'use strict';
  const ZN = window.ZN, S = ZN.store, U = ZN.util;
  const WRITE = new Set(['create_task', 'update_task', 'record_completed_work']);
  const FIELDS = {
    list_notebooks: [], search_notes: ['query', 'limit'], read_note: ['pageId'], list_todo_lists: [],
    list_tasks: ['listId', 'includeDone', 'offset', 'limit'],
    create_task: ['listId', 'text', 'priority', 'due', 'note', 'operationId'],
    update_task: ['listId', 'taskId', 'expectedRevision', 'done', 'text', 'priority', 'due', 'note', 'operationId'],
    record_completed_work: ['listId', 'project', 'summary', 'details', 'source', 'operationId']
  };
  const MAX_LEDGER = 2000, MAX_TASKS = 500, MAX_TEXT = 64000;
  let queue = Promise.resolve(), writing = false;
  const history = [];
  const clone = value => JSON.parse(JSON.stringify(value));
  const own = (o, key) => Object.prototype.hasOwnProperty.call(o, key);
  function fail(message) { throw new Error(message); }
  function canonical(value) {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (value && typeof value === 'object') return '{' + Object.keys(value).sort().filter(k => value[k] !== undefined)
      .map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
    return JSON.stringify(value);
  }
  async function digest(value) {
    if (!window.crypto || !window.crypto.subtle) fail('Secure task revisions are unavailable in this browser. Open Z Note in a current browser.');
    const bytes = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(value)));
    return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
  }
  const revision = task => digest(task);
  function str(value, name, max, empty) {
    if (typeof value !== 'string' || value.length > max || (!empty && !value.trim())) fail('Invalid ' + name + '.');
    return value;
  }
  function active(permissions) {
    if (!permissions || (permissions.isActive && !permissions.isActive())) fail('AI connection ended or the request expired. Reconnect and try again.');
  }
  function allowed(page, permissions) {
    if (!page || !S.isLive(page)) return false;
    const nb = page.type === 'notebook' ? page : S.notebookOf(page.id);
    return !!nb && Array.isArray(permissions.notebookIds) && permissions.notebookIds.includes(nb.id);
  }
  function pageFor(id, permissions, write) {
    active(permissions); str(id, 'page ID', 128);
    const page = S.get(id);
    if (!allowed(page, permissions)) fail('That page is unavailable or is outside the notebooks allowed for AI.');
    if (write && (!Array.isArray(permissions.writeListIds) || !permissions.writeListIds.includes(id))) fail('Task editing is not allowed for that to-do list. Enable it in AI connections.');
    return page;
  }
  function listFor(id, permissions, write) {
    const p = pageFor(id, permissions, write);
    if (p.type !== 'todo' || !p.content || !Array.isArray(p.content.tasks)) fail('Choose an existing to-do list.');
    return p;
  }
  function title(p) { return String(p.title || 'Untitled').slice(0, 1000); }
  function textOf(p) {
    const c = p.content || {};
    if (p.type === 'note') return (c.blocks || []).map(b => U.text(b.html || '')).join('\n');
    if (p.type === 'todo') return (c.tasks || []).map(t => (t.done ? '[x] ' : '[ ] ') + t.text + (t.note ? '\n' + t.note : '')).join('\n');
    if (p.type === 'board') return (c.items || []).map(i => [i.title, i.text ? U.text(i.text) : ''].filter(Boolean).join('\n')).join('\n');
    if (p.type === 'budget' && ZN.budget && ZN.budget.textOf) return ZN.budget.textOf(p);
    return '';
  }
  function taskData(t, rev) {
    return { id: t.id, text: String(t.text || '').slice(0, 4000), done: !!t.done,
      priority: ZN.tasks.priorityOf(t), due: t.due || null, note: String(t.note || '').slice(0, 16000),
      created: t.created || 0, doneAt: t.doneAt || 0, revision: rev,
      truncated: String(t.text || '').length > 4000 || String(t.note || '').length > 16000 };
  }
  function validate(name, a) {
    if (!own(FIELDS, name)) fail('Unknown Z Note AI command.');
    if (!a || typeof a !== 'object' || Array.isArray(a)) fail('Command arguments must be an object.');
    if (Object.keys(a).some(k => !FIELDS[name].includes(k))) fail('Unexpected command argument.');
    if (own(a, 'listId')) str(a.listId, 'list ID', 128);
    if (WRITE.has(name)) {
      if (typeof a.operationId !== 'string' || !/^[A-Za-z0-9_.:-]{8,128}$/.test(a.operationId)) fail('operationId must be a stable identifier of 8–128 letters, digits, dots, underscores, colons or hyphens.');
      if (own(a, 'text')) str(a.text, 'task text', 4000);
      if (own(a, 'note')) str(a.note, 'task note', 16000, true);
      if (own(a, 'priority') && !['A', 'B', 'C'].includes(a.priority)) fail('Priority must be A, B or C.');
      if (own(a, 'done') && typeof a.done !== 'boolean') fail('done must be true or false.');
      if (own(a, 'due') && a.due !== null) {
        if (typeof a.due !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(a.due) ||
          !Number.isFinite(Date.parse(a.due + 'T00:00:00Z')) || new Date(a.due + 'T00:00:00Z').toISOString().slice(0, 10) !== a.due) fail('Due date must be a real date in YYYY-MM-DD form, or null.');
      }
    }
    if (name === 'create_task') str(a.text, 'task text', 4000);
    if (name === 'update_task') {
      str(a.taskId, 'task ID', 128);
      if (typeof a.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(a.expectedRevision)) fail('Read the task first and supply its expectedRevision.');
      if (!['done', 'text', 'priority', 'due', 'note'].some(k => own(a, k))) fail('Supply at least one task field to update.');
    }
    if (name === 'record_completed_work') {
      str(a.project, 'project', 500); str(a.summary, 'summary', 4000);
      if (own(a, 'details')) str(a.details, 'details', 16000, true);
      if (own(a, 'source')) str(a.source, 'source', 2000, true);
    }
  }
  function safe(permissions, ownPause) {
    active(permissions);
    if (S.memoryOnly) fail('AI changes require working browser storage. Save a backup and open a normal browser window.');
    const draft = window.document && document.querySelector ? document.querySelector('.todo-input') : null;
    if (draft && typeof draft.value === 'string' && draft.value.trim()) fail('Finish adding the task in Z Note by pressing Enter, or clear its draft, before changing tasks with AI.');
    const update = ZN.updateNative && ZN.updateNative.state ? ZN.updateNative.state() : {};
    if (update.busy || update.installAttempted) fail('An application update is in progress or needs recovery. Finish it before editing tasks with AI.');
    const sync = ZN.sync && ZN.sync.activity ? ZN.sync.activity() : {};
    if (sync.busy || (sync.paused && (!ownPause || sync.pauseDepth !== 1))) fail('The notebook is syncing, opening a folder or paused for an update. Try again when it finishes.');
  }
  async function prepare(permissions) {
    safe(permissions, false);
    if (S.otherWindowsOpen && await S.otherWindowsOpen()) fail('Close the other Z Note windows before changing tasks with AI.');
    safe(permissions, false);
    const view = ZN.shell && ZN.shell.view();
    if (view && view.prepareExport) await view.prepareExport();
    safe(permissions, false);
    await S.checkpoint();
    safe(permissions, false);
  }
  function ledgerOf(p) {
    const entries = p.content.aiOperations;
    if (entries !== undefined && !Array.isArray(entries)) fail('This list has invalid AI history. No changes were made.');
    return entries || [];
  }
  function refresh(id) { S.emit('external', [id]); S.emit('ai'); }
  async function resultFor(page, task, a, replayed) {
    const snapshot = clone(task);
    return { listId: page.id, task: taskData(snapshot, await revision(snapshot)), operationId: a.operationId, replayed, saved: true };
  }
  async function write(name, a, permissions) {
    const listId = a.listId || (name === 'record_completed_work' && permissions.workLogListId);
    if (!listId) fail('Ask the user which notebook and to-do list to use, then supply listId.');
    listFor(listId, permissions, true);
    const signature = await digest({ name, arguments: Object.assign({}, a, { listId }) });
    active(permissions);
    await prepare(permissions);
    let paused = false;
    try {
      if (ZN.sync && ZN.sync.pause) { const waiting = ZN.sync.pause(); paused = true; await waiting; }
      safe(permissions, paused);
      let page = listFor(listId, permissions, true);
      let ledger = ledgerOf(page);
      const prior = ledger.find(e => e.id === a.operationId);
      if (prior) {
        if (prior.signature !== signature) fail('That operationId was already used for a different change. Use a new ID for a new action.');
        if (prior.undone) fail('This action was undone in Z Note. Use a new operationId only if the user asks to apply it again.');
        const task = page.content.tasks.find(t => t.id === prior.taskId);
        if (!task) fail('That action already ran, but its task has since been removed or moved. Read the list again; no duplicate was created.');
        await S.checkpoint();
        return resultFor(page, task, a, true);
      }
      if (ledger.length >= MAX_LEDGER) fail('This list has reached its AI change-history limit. Choose another list; existing tasks are unchanged.');
      const before = canonical(page.content), beforeCopy = clone(page.content);
      let task, previousTask = null;
      if (name === 'update_task') {
        previousTask = page.content.tasks.find(t => t.id === a.taskId);
        if (!previousTask) fail('That task is unavailable. Read the list again.');
        if (await revision(previousTask) !== a.expectedRevision) fail('That task changed since it was read. Read it again and ask for the intended update.');
        safe(permissions, paused);
        if (S.get(listId) !== page || canonical(page.content) !== before) fail('This list changed while preparing the edit. Read it again; no change was applied.');
        listFor(listId, permissions, true);
        task = clone(previousTask);
        for (const key of ['text', 'note', 'due']) if (own(a, key)) task[key] = a[key];
        if (own(a, 'priority')) ZN.tasks.setPriority(task, a.priority);
        if (own(a, 'done')) { task.done = a.done; task.doneAt = a.done ? (previousTask.done && previousTask.doneAt ? previousTask.doneAt : Date.now()) : 0; }
      } else {
        const completed = name === 'record_completed_work';
        task = ZN.tasks.newTask(completed ? a.summary : a.text, {
          priority: completed ? 'B' : a.priority || 'B', due: completed ? null : a.due || null,
          note: completed ? ['Project: ' + a.project, a.details || '', a.source ? 'Source: ' + a.source : ''].filter(Boolean).join('\n\n') : a.note || '',
          done: completed, doneAt: completed ? Date.now() : 0
        });
      }
      // There is no await between the final access/revision check and mutation.
      safe(permissions, paused);
      listFor(listId, permissions, true);
      if (S.get(listId) !== page || canonical(page.content) !== before) fail('This list changed while preparing the edit. Read it again; no change was applied.');
      if (previousTask) page.content.tasks.splice(page.content.tasks.indexOf(previousTask), 1, task);
      else page.content.tasks.push(task);
      page.content.aiOperations = ledger.concat([{ id: a.operationId, signature, taskId: task.id, at: Date.now() }]);
      if (name === 'record_completed_work') page.content.hideDone = false;
      S.touch(page.id);
      const after = canonical(page.content);
      history.push({ pageId: page.id, before: beforeCopy, after, operationId: a.operationId });
      if (history.length > 20) history.shift();
      refresh(page.id);
      try { await S.checkpoint(); }
      catch (_) { fail('The task changed in this window, but saving could not be confirmed. Keep Z Note open. Retry the same operationId after fixing storage; do not submit a new ID.'); }
      return resultFor(page, task, a, false);
    } finally { if (paused) ZN.sync.resume(); }
  }
  async function read(name, a, permissions) {
    active(permissions);
    if (name === 'list_notebooks') return { notebooks: S.notebooks().filter(p => allowed(p, permissions)).map(p => ({ id: p.id, title: title(p) })) };
    if (name === 'list_todo_lists') return { lists: S.live('todo').filter(p => allowed(p, permissions)).map(p => ({
      id: p.id, title: title(p), notebookId: S.notebookOf(p.id).id,
      canWrite: Array.isArray(permissions.writeListIds) && permissions.writeListIds.includes(p.id), isWorkLog: permissions.workLogListId === p.id
    })) };
    if (name === 'search_notes') {
      str(a.query, 'search query', 500);
      const limit = a.limit === undefined ? 25 : a.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail('Search limit must be between 1 and 100.');
      const terms = a.query.trim().toLowerCase().split(/\s+/), results = [];
      for (const p of S.live()) {
        if (p.type === 'notebook' || !allowed(p, permissions)) continue;
        const body = textOf(p), text = title(p) + '\n' + (p.tags || []).join(' ') + '\n' + body;
        if (!terms.every(t => text.toLowerCase().includes(t))) continue;
        const hit = Math.max(0, body.toLowerCase().indexOf(terms[0])), start = Math.max(0, hit - 80);
        results.push({ pageId: p.id, title: title(p), type: p.type, notebookId: S.notebookOf(p.id).id,
          excerpt: (start ? '…' : '') + body.slice(start, start + 400) + (body.length > start + 400 ? '…' : '') });
        if (results.length > limit) break;
      }
      return { results: results.slice(0, limit), truncated: results.length > limit };
    }
    if (name === 'read_note') {
      const p = pageFor(a.pageId, permissions, false), text = textOf(p);
      return { pageId: p.id, title: title(p), type: p.type, notebookId: (S.notebookOf(p.id) || p).id, text: text.slice(0, MAX_TEXT), truncated: text.length > MAX_TEXT };
    }
    if (name === 'list_tasks') {
      if (own(a, 'includeDone') && typeof a.includeDone !== 'boolean') fail('includeDone must be true or false.');
      const offset = a.offset === undefined ? 0 : a.offset, limit = a.limit === undefined ? 100 : a.limit;
      if (!Number.isInteger(offset) || offset < 0 || offset > 100000) fail('Task offset must be between 0 and 100000.');
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TASKS) fail('Task limit must be between 1 and 500.');
      const p = listFor(a.listId, permissions, false);
      const selected = p.content.tasks.filter(t => a.includeDone !== false || !t.done);
      const tasks = clone(selected.slice(offset, offset + limit));
      const result = []; let size = 0;
      for (const t of tasks) {
        const item = taskData(t, await revision(t)), itemSize = JSON.stringify(item).length;
        if (result.length && size + itemSize > 512000) break;
        result.push(item); size += itemSize;
      }
      active(permissions); listFor(a.listId, permissions, false);
      const more = offset + result.length < selected.length;
      return { listId: p.id, tasks: result, truncated: more, nextOffset: more ? offset + result.length : null };
    }
    fail('Unknown Z Note AI command.');
  }
  function execute(name, args, permissions) {
    // Copy caller arguments so an object cannot change while a queued request waits.
    try { validate(name, args); args = clone(args); active(permissions); } catch (e) { return Promise.reject(e); }
    const attempt = queue.then(async () => {
      if (!WRITE.has(name)) return read(name, args, permissions);
      writing = true;
      try { return await write(name, args, permissions); } finally { writing = false; }
    });
    queue = attempt.catch(() => {});
    return attempt;
  }
  function undoLast() {
    const attempt = queue.then(async () => {
      const step = history[history.length - 1];
      if (!step) fail('There is no AI change to undo in this window.');
      const page = S.get(step.pageId), nb = page && S.notebookOf(page.id);
      if (!page || !S.isLive(page) || !nb || canonical(page.content) !== step.after) fail('This list changed after the AI edit. Undo was stopped to keep newer changes.');
      const permissions = { notebookIds: [nb.id], writeListIds: [page.id] };
      writing = true;
      let paused = false;
      try {
        await prepare(permissions);
        if (ZN.sync && ZN.sync.pause) { const waiting = ZN.sync.pause(); paused = true; await waiting; }
        safe(permissions, paused);
        if (S.get(page.id) !== page || canonical(page.content) !== step.after) fail('This list changed while preparing Undo. No newer changes were overwritten.');
        const ledger = clone(ledgerOf(page));
        const operation = ledger.find(e => e.id === step.operationId);
        if (operation) operation.undone = true;
        page.content = clone(step.before);
        page.content.aiOperations = ledger;
        S.touch(page.id); refresh(page.id);
        history.pop();
        // Older full-content snapshots no longer match the durable undone ledger.
        history.length = 0;
        try { await S.checkpoint(); }
        catch (_) { fail('Undo changed this window, but saving could not be confirmed. Keep Z Note open and retry saving.'); }
        return { undone: true, listId: page.id, operationId: step.operationId, saved: true };
      } finally { if (paused) ZN.sync.resume(); writing = false; }
    });
    queue = attempt.catch(() => {});
    return attempt;
  }
  ZN.aiCommands = { execute, undoLast, hasUndo: () => history.length > 0, busy: () => writing, revision };
})();

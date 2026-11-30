/* Z Note · opt-in connection to the local MCP bridge. No notebook files are edited here. */
(function () {
  'use strict';
  const ZN = window.ZN, S = ZN.store, U = ZN.util, h = U.h;
  const key = 'zn.ai.' + window.location.pathname;
  const listeners = new Set();
  let config = { pairing: '', notebookIds: [], writeListIds: [] }, session = null;
  let connecting = false, generation = 0, status = 'Disconnected. Your notebooks are private until you connect.', activeWork = Promise.resolve();
  function notify() { listeners.forEach(fn => fn()); }
  function parsePairing(value) {
    const match = /^znote-ai:(\d{4,5}):([a-f0-9]{64})$/.exec(String(value || '').trim());
    if (!match || +match[1] < 1024 || +match[1] > 65535) throw new Error('Paste the connection code from Z Note MCP.');
    return { url: 'http://127.0.0.1:' + +match[1], token: match[2] };
  }
  function save() {
    // Connection credentials and permissions stay on this browser/PC, outside notebook backups and sync.
    localStorage.setItem(key, JSON.stringify(config));
  }
  async function request(target, route, method, body, signal) {
    const headers = { Authorization: 'Bearer ' + target.token };
    if (target.id) headers['X-ZNote-Session'] = target.id;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(target.url + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      signal, cache: 'no-store', credentials: 'omit', redirect: 'error' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error && (data.error.message || data.error) || 'The local AI connection was not accepted.');
    return data;
  }
  async function disconnect(message) {
    generation++;
    const previous = session;
    session = null;
    let releasing = Promise.resolve();
    if (previous) {
      previous.abort.abort();
      releasing = request(previous, '/bridge/disconnect', 'POST', {}, AbortSignal.timeout(3000)).catch(() => {});
    }
    status = message || 'Disconnected. AI access has stopped.';
    notify();
    await Promise.all([releasing, activeWork.catch(() => {})]);
  }
  async function poll(current) {
    while (session === current) {
      try {
        const reply = await request(current, '/bridge/poll', 'GET', undefined, current.abort.signal);
        if (session !== current) return;
        const job = reply.request;
        if (!job) continue;
        let result;
        if (!job.id || typeof job.name !== 'string' || !Number.isFinite(job.expiresAt)) throw new Error('Invalid request from the AI bridge.');
        const permissions = { notebookIds: config.notebookIds.slice(), writeListIds: config.writeListIds.slice(),
          isActive: () => session === current && job.expiresAt > Date.now() };
        try {
          if (!permissions.isActive()) throw new Error('This AI request expired before it could run. Ask again.');
          activeWork = ZN.aiCommands.execute(job.name, job.arguments || {}, permissions);
          result = { id: job.id, result: await activeWork };
          status = 'Connected · last request: ' + job.name.replace(/_/g, ' ');
        } catch (error) {
          result = { id: job.id, error: { message: String(error.message || error), code: error.code || 'APP_ERROR' } };
          status = 'Connected · ' + result.error.message;
        }
        notify();
        if (session === current) await request(current, '/bridge/result', 'POST', result, current.abort.signal);
      } catch (error) {
        if (session !== current) return;
        session = null; current.abort.abort();
        request(current, '/bridge/disconnect', 'POST', {}, AbortSignal.timeout(3000)).catch(() => {});
        status = 'Connection stopped. Reconnect to continue. ' + (error.message || 'The local server is unavailable.');
        notify();
        return;
      }
    }
  }
  async function connect(next) {
    if (connecting) return;
    if (window.location.protocol !== 'file:') throw new Error('Open the downloaded Z Note app on this PC to connect local AI.');
    if (!ZN.aiCommands || S.memoryOnly) throw new Error('Z Note needs working browser storage before AI can connect.');
    if (!next.notebookIds.length) throw new Error('Select at least one notebook that AI may read.');
    const target = parsePairing(next.pairing);
    connecting = true;
    try {
      await disconnect('Connecting to the local AI server…');
      const attempt = generation;
      const reply = await request(target, '/bridge/connect', 'POST', {}, AbortSignal.timeout(5000));
      if (typeof reply.sessionId !== 'string' || !reply.sessionId) throw new Error('The AI server returned an invalid connection.');
      if (generation !== attempt) {
        request(Object.assign({}, target, { id: reply.sessionId }), '/bridge/disconnect', 'POST', {}, AbortSignal.timeout(3000)).catch(() => {});
        return;
      }
      config = { pairing: next.pairing.trim(), notebookIds: [...new Set(next.notebookIds)], writeListIds: [...new Set(next.writeListIds)] };
      session = Object.assign(target, { id: reply.sessionId, abort: new AbortController() });
      try { save(); } catch (_) { /* Connection works for this session even if preferences cannot be remembered. */ }
      status = 'Connected. AI can use only the notebooks and lists selected below.';
      notify();
      poll(session);
    } finally { connecting = false; notify(); }
  }
  function pane() {
    const statusEl = h('p.set-note', { role: 'status', 'aria-live': 'polite' }, status);
    const pairing = h('input.input', { type: 'password', autocomplete: 'off', spellcheck: false,
      value: config.pairing, placeholder: 'znote-ai:port:connection-code', 'aria-label': 'Z Note MCP connection code' });
    const reads = new Map(), writes = new Map();
    const choices = h('div.ai-permissions');
    S.notebooks().forEach(notebook => {
      const read = h('input', { type: 'checkbox', checked: config.notebookIds.includes(notebook.id) });
      reads.set(notebook.id, read);
      const section = h('div.set-group', h('label.ai-choice', read, 'Read ', ZN.pageTitle(notebook)));
      const lists = S.live('todo').filter(page => S.notebookOf(page.id)?.id === notebook.id);
      lists.forEach(page => {
        const write = h('input', { type: 'checkbox', checked: config.writeListIds.includes(page.id) && read.checked });
        write.disabled = !read.checked;
        writes.set(page.id, write);
        section.append(h('label.ai-choice.ai-list-choice', write, 'Edit tasks in ', ZN.pageTitle(page)));
      });
      read.addEventListener('change', () => lists.forEach(page => {
        const write = writes.get(page.id); write.disabled = !read.checked; if (!read.checked) write.checked = false;
      }));
      choices.append(section);
    });
    if (!reads.size) choices.append(h('p.set-note', 'Create or open a notebook first.'));
    const connectButton = h('button.btn.primary', { type: 'button', onclick: async () => {
      connectButton.disabled = true;
      try {
        await connect({ pairing: pairing.value, notebookIds: [...reads].filter(([, el]) => el.checked).map(([id]) => id),
          writeListIds: [...writes].filter(([, el]) => el.checked && !el.disabled).map(([id]) => id) });
      } catch (error) { status = 'Could not connect: ' + error.message; notify(); }
      finally { connectButton.disabled = false; }
    } }, 'Connect / apply access');
    const stop = h('button.btn', { type: 'button', onclick: () => disconnect() }, 'Disconnect');
    const undo = h('button.btn', { type: 'button', onclick: async () => {
      try { await ZN.aiCommands.undoLast(); status = 'The last AI task change was undone.'; }
      catch (error) { status = error.message; }
      notify();
    } }, 'Undo last AI task change');
    const forget = h('button.btn.quiet', { type: 'button', onclick: async () => {
      await disconnect(); config = { pairing: '', notebookIds: [], writeListIds: [] };
      try { localStorage.removeItem(key); } catch (_) {}
      pairing.value = ''; reads.forEach(el => { el.checked = false; });
      writes.forEach(el => { el.checked = false; el.disabled = true; });
      status = 'Connection code and permissions forgotten on this PC.'; notify();
    } }, 'Forget connection');
    function refresh() {
      if (!statusEl.isConnected) { listeners.delete(refresh); return; }
      statusEl.textContent = status; stop.disabled = !session && !connecting; connectButton.disabled = connecting;
      undo.disabled = !ZN.aiCommands || !ZN.aiCommands.hasUndo() || ZN.aiCommands.busy();
      // Changes to access take effect immediately by ending the current lease.
    }
    choices.addEventListener('change', () => { if (session) disconnect('Access selection changed. Click Connect / apply access when ready.'); });
    pairing.addEventListener('input', () => { if (session) disconnect('Connection code changed. Click Connect / apply access when ready.'); });
    listeners.add(refresh);
    stop.disabled = !session; undo.disabled = !ZN.aiCommands || !ZN.aiCommands.hasUndo();
    return h('div.settings',
      h('div.set-group', h('h3', 'ChatGPT & Codex'),
        h('p.set-note', 'Search notes, update tasks and record finished work when you ask in chat. The AI asks which notebook and list to use if you have not named one.'),
        statusEl,
        h('p.set-note', 'Ask Codex for your Z Note connection code and paste it below. Keep this window open while using AI.'),
        h('label', 'Connection code on this PC', pairing),
        h('p.set-note', 'Only selected notebooks are shared with your AI service. These access settings stay on this PC.')),
      h('div.set-group', h('h3', 'Choose AI access'), choices),
      h('div.set-actions', connectButton, stop, undo, forget),
      h('p.set-note', 'Finished work appears checked and struck through. Nothing is logged automatically. Use Sync before switching PCs.'),
      h('p.set-note', 'ChatGPT web needs an additional secure tunnel connection. See the Z Note AI setup guide.'));
  }
  function init() {
    try {
      const stored = JSON.parse(localStorage.getItem(key) || 'null');
      if (stored && typeof stored.pairing === 'string' && Array.isArray(stored.notebookIds) && Array.isArray(stored.writeListIds)) {
        parsePairing(stored.pairing); config = stored;
      }
    } catch (_) {}
    // Explicit connect after each app launch: cached permissions never enable AI by themselves.
    window.addEventListener('pagehide', () => { if (session) session.abort.abort(); session = null; });
  }
  ZN.ai = { init, pane, connect, disconnect, parsePairing, state: () => ({ connected: !!session, connecting, status }) };
})();

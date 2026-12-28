'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../app/js/mobile.js'), 'utf8');
const googleSource = fs.readFileSync(path.join(__dirname, '../app/js/google-drive.js'), 'utf8');
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
function node(tag, ...args) {
  const props = args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) && !args[0].tag ? args.shift() : {};
  const el = { tag, props, children: args.flat(Infinity).filter(x => x != null), isConnected: true,
    value: props.value || '', disabled: !!props.disabled, hidden: false, focus() {},
    setAttribute(name, value) { this.props[name] = value; },
    append(...values) { this.children.push(...values.flat(Infinity).filter(x => x != null)); },
    replaceChildren(...values) { this.children = []; this.append(...values); },
    get childElementCount() { return this.children.filter(x => x && x.tag).length; },
    get textContent() { return this.children.map(textOf).join(' '); }, set textContent(value) { this.children = [value]; }
  };
  return el;
}
const textOf = el => typeof el === 'string' ? el : el && el.children ? el.children.map(textOf).join(' ') : '';
const walk = el => [el, ...(el && el.children || []).flatMap(walk)];
const button = (modal, text) => walk(modal.el).find(el => el && el.tag && el.tag.startsWith('button') && textOf(el).trim() === text);
const input = modal => walk(modal.el).find(el => el && el.tag && el.tag.startsWith('input'));
function events() {
  const listeners = new Map();
  return { listeners,
    addEventListener(name, fn) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn); },
    removeEventListener(name, fn) { listeners.get(name)?.delete(fn); },
    emit(name) { for (const fn of [...listeners.get(name) || []]) fn(); }
  };
}
function harness(platform, options = {}) {
  const calls = [], modals = [], confirms = [], uploads = [], timers = new Map(), meta = new Map();
  let timerID = 0, connected = options.connected !== false, authPending = false, statusReads = 0;
  const handle = { mobileHandle: true, platform, treeId: 'drive!newfolder', path: [], kind: 'directory', name: 'Travel', displayPath: 'OneDrive/Travel' };
  const document = { ...events(), visibilityState: 'visible', documentElement: { classList: { add() {} } } };
  const window = { ...events() };
  const bridge = { postMessage(raw) {
    const message = JSON.parse(raw); calls.push(message);
    Promise.resolve().then(async () => {
      const { method, args } = message;
      if (method.startsWith('google.')) return options.google(method, args);
      if (method === 'drive.status') {
        statusReads++;
        if (options.status) return options.status(statusReads, { connected, authPending });
        return { configured: true, clientId: '1d1e8546-1f28-4767-87e1-3664975237a5', connected, authPending };
      }
      if (method === 'drive.signIn') { authPending = true; return { pending: true }; }
      if (method === 'drive.cancelSignIn') { authPending = false; return {}; }
      if (method === 'drive.list') return options.list || { driveId: 'drive', itemId: 'root', name: 'OneDrive', entries: [] };
      if (method === 'drive.createNotebook') {
        if (options.create) return options.create(args);
        if (options.createError) throw options.createError;
        return { ...handle, name: args.name, displayPath: 'OneDrive/' + args.name };
      }
      if (method === 'drive.select') return handle;
      throw new Error('Unexpected operation: ' + method);
    }).then(result => bridge.onmessage({ data: JSON.stringify({ id: message.id, ok: true, result }) }),
      error => bridge.onmessage({ data: JSON.stringify({ id: message.id, ok: false, error: { name: error.name, message: error.message } }) }));
  } };
  const ZN = window.ZN = { util: { h: node, clear: el => el.replaceChildren() }, icon: () => node('svg'),
    awake: { init() { throw new Error('Phone must not start keep-awake'); } },
    store: { on: () => () => {}, emit() {} }, updates: {},
    db: { get: async (_, key) => meta.get(key), put: async (_, value, key) => meta.set(key, value) },
    sync: { dir: null, statusText: () => 'Synced',
      async createNotebook(value) { uploads.push(value); if (options.uploadError) throw options.uploadError; this.dir = value; return true; },
      async openExisting() { return window.showDirectoryPicker(); }, now() { throw new Error('Not connected yet'); } },
    ui: { toast() {}, async confirm(message) { confirms.push(message); return options.confirm !== false; },
      modal(o) {
        const el = node('div.modal', ...o.body || []);
        for (const b of o.buttons || []) el.append(node('button', { onclick: b.onClick || (() => modal.close()) }, b.label));
        const modal = { o, el, closed: false, close() { if (this.closed || o.beforeClose && o.beforeClose() === false) return; this.closed = true; if (o.onClose) o.onClose(); } };
        modals.push(modal); return modal;
      }
    }
  };
  window.ZNoteMobileConfig = { platform, bridge, redirectURI: 'io.github.zweeee.znote.ios://auth' };
  const context = { window, document, Blob, File, DOMException, Uint8Array, atob, btoa,
    setTimeout(fn, ms) { timers.set(++timerID, { fn, ms }); return timerID; }, clearTimeout(id) { timers.delete(id); } };
  if (options.google) vm.runInNewContext(googleSource, context);
  vm.runInNewContext(source, context); ZN.mobile.prepare();
  const active = () => modals.filter(x => !x.closed).at(-1);
  async function click(el) { assert.ok(el); assert.equal(el.disabled, false); await el.props.onclick({ currentTarget: el, target: el }); await settle(); }
  async function poll() {
    const entry = [...timers].find(([, x]) => x.ms <= 3000);
    assert.ok(entry, 'a recovery/status poll is scheduled'); timers.delete(entry[0]); entry[1].fn(); await settle();
  }
  return { window, document, ZN, calls, modals, confirms, uploads, timers, meta, active, click, poll, get statusReads() { return statusReads; } };
}

const pcButton = 'Open PC folder in Google Drive';
test('iPhone asks for optional folder access independently of the existing file grant', async () => {
  let pending = false, connected = false, selected = '';
  const h = harness('ios', { google(method, args) {
    if (method === 'google.status') return { connected: true, folderConnected: connected, folderAuthPending: pending, folderTreeId: selected };
    if (method === 'google.folder.signIn') { pending = true; return { pending }; }
    if (method === 'google.folder.find') return { treeId: 'notebook-1' };
    if (method === 'google.folder.select') { selected = args.treeId; return { selected: true }; }
    throw new Error(method);
  } });
  h.ZN.sync.attach = async (dir, options) => {
    assert.equal(options.existing, true);
    assert.equal(dir.googleFolder, true);
    assert.equal(await dir.queryPermission(), 'granted');
    h.ZN.sync.dir = dir; h.ZN.sync.direct = true;
    return true;
  };
  h.ZN.sourceFolder.open();
  const opening = h.click(button(h.active(), pcButton)); await settle();
  assert.match(textOf(h.active().el), /delete all your Drive files/);
  assert.ok(h.calls.every(c => c.method === 'google.status'));
  await h.click(button(h.active(), 'Sign in with Google'));
  assert.equal(selected, '');
  connected = true; pending = false;
  h.window.emit('focus'); await opening;
  assert.equal(selected, 'notebook-1');
  assert.match(h.confirms[0], /Changes and deletions/);
  assert.equal(h.ZN.sourceFolder.info().notebookPath, 'Google Drive / My Drive / Z Note notebook');
  assert.equal(h.uploads.length, 0);
  assert.equal(h.calls.some(c => /google\.(?:list|signIn|write)/.test(c.method)), false);
  assert.equal(h.ZN.mobile.restoreHandle({ ...h.ZN.sync.dir, treeId: '../invalid' }), null);
  assert.equal(h.ZN.mobile.restoreHandle({ ...h.ZN.sync.dir, googleDrive: true }), null);
});

test('closing the iPhone folder sign-in or declining the folder preserves the current sync location', async () => {
  let signed = false;
  const h = harness('ios', { confirm: false, google(method) {
    if (method === 'google.status') return { connected: true, folderConnected: signed };
    if (method === 'google.folder.find') return { treeId: 'notebook-1' };
    return {};
  } });
  const original = h.ZN.sync.dir = { googleDrive: true, name: 'Keep', displayPath: 'Google Drive / Keep' };
  h.ZN.sourceFolder.open();
  const opening = h.click(button(h.active(), pcButton)); await settle();
  h.active().close(); await opening;
  assert.equal(h.calls.filter(c => c.method === 'google.folder.cancelSignIn').length, 1);
  signed = true;
  await h.click(button(h.active(), pcButton));
  assert.equal(h.calls.some(c => c.method === 'google.folder.select' || c.method === 'google.signOut'), false);
  assert.equal(h.ZN.sync.dir, original);
  assert.equal(h.uploads.length, 0);
});

test('iPhone offers the folder on first launch while Android keeps its existing limited scope', async () => {
  for (const platform of ['ios', 'android']) {
    const h = harness(platform, { google: () => ({}) });
    await h.ZN.setup.init();
    assert.equal(!!button(h.active(), pcButton), platform === 'ios');
    h.active().close();
    h.ZN.sourceFolder.open();
    assert.equal(!!button(h.active(), pcButton), platform === 'ios');
    assert.ok(h.calls.every(c => c.method === 'google.status'));
  }
});

for (const platform of ['ios', 'android']) {
  test(platform + ': setup, sidebar and settings share the same five actions without signing in', async () => {
    const h = harness(platform, { google: () => ({}) });
    const rows = ['Download backup', 'Restore from backup', 'Open from existing folder', 'Save to local folder', 'Save on Google Drive'];
    const actions = root => walk(root).filter(el => el?.tag?.includes('.notebook-action') && el.tag.startsWith('button')).map(el => textOf(el).trim());
    await h.ZN.setup.init();
    assert.deepEqual(actions(h.active().el), rows);
    await h.click(button(h.active(), 'Use this phone for now'));
    assert.equal(h.meta.get(platform + 'Setup'), true);
    h.active().close();
    assert.deepEqual(actions(h.ZN.sync.pane()), rows);
    h.ZN.sourceFolder.open();
    assert.equal(h.active().o.title, 'Sync & backup');
    assert.deepEqual(actions(h.active().el), rows);
    const open = button(h.active(), rows[2]);
    const providers = walk(h.active().el).find(el => el?.tag === 'div.notebook-open-options');
    assert.equal(providers.hidden, true);
    await h.click(open);
    assert.equal(providers.hidden, false);
    assert.equal(open.props['aria-expanded'], 'true');
    assert.ok(button({ el: providers }, 'Open from Google Drive'));
    assert.ok(button({ el: providers }, 'Open OneDrive notebook'));
    assert.equal(!!button({ el: providers }, pcButton), platform === 'ios');
    await h.click(open);
    assert.equal(providers.hidden, true);
    assert.equal(open.props['aria-expanded'], 'false');
    assert.deepEqual(h.calls, []);
  });
  test(platform + ': saving to a local folder exports only after consent, without changing sync', async () => {
    for (const confirm of [true, false]) {
      const h = harness(platform, { confirm, google: () => ({}) });
      const current = h.ZN.sync.dir = { googleDrive: true, displayPath: 'Google Drive / Journal.znote.json' };
      const saves = [];
      h.ZN.settings = { async download(options) { saves.push(!!options?.localCopy); } };
      h.ZN.sourceFolder.open();
      await h.click(button(h.active(), 'Download backup'));
      await h.click(button(h.active(), 'Save to local folder'));
      assert.match(h.confirms[0], /one-time JSON copy/);
      assert.deepEqual(saves, confirm ? [false, true] : [false]);
      assert.equal(h.ZN.sync.dir, current);
      assert.deepEqual(h.calls, []);
    }
  });
  test(platform + ': Save on Google Drive reuses the linked file and keeps failed sync actionable', async () => {
    const h = harness(platform, { google: () => ({}) });
    const current = h.ZN.sync.dir = { googleDrive: true, displayPath: 'Google Drive / Journal.znote.json' };
    h.ZN.sync.direct = true;
    let calls = 0;
    h.ZN.sync.now = async () => ++calls === 1;
    h.ZN.sourceFolder.open();
    const save = button(h.active(), 'Save on Google Drive');
    await h.click(save);
    assert.match(textOf(h.active().el), /Synced with Google Drive \/ Journal.znote.json/);
    h.ZN.sync.lastError = 'A conflict was detected';
    await h.click(save);
    assert.match(textOf(h.active().el), /A conflict was detected/);
    assert.equal(calls, 2);
    assert.equal(h.ZN.sync.dir, current);
    assert.equal(save.disabled, false);
    assert.equal(h.uploads.length, 0);
    assert.deepEqual(h.calls, []);
  });
  test(platform + ': Save on Google Drive detects duplicate names including pasted file extensions', async () => {
    const h = harness(platform, { google: method => method === 'google.status' ? { connected: true } :
      { files: [{ id: 'file-id', name: 'Trip.znote.json', appProperties: { znote: 'notebook1' } }] } });
    h.ZN.ui.prompt = async () => '  TRIP.znote.json  ';
    h.ZN.sourceFolder.open();
    await h.click(button(h.active(), 'Save on Google Drive'));
    assert.match(textOf(h.active().el), /already exists/);
    assert.equal(h.uploads.length, 0);
    assert.equal(h.ZN.sync.dir, null);
  });
  test(platform + ': Google authorization resumes on focus, confirms before upload and restores a Google handle', async () => {
    let signed = false, pending = false;
    const h = harness(platform, { google(method) {
      if (method === 'google.status') return { connected: signed, authPending: pending };
      if (method === 'google.signIn') { pending = true; return { pending: true }; }
      if (method === 'google.list') return { files: [] };
      throw new Error(method);
    } });
    h.ZN.ui.prompt = async () => 'Test file';
    h.ZN.sourceFolder.open();
    const opening = h.click(button(h.active(), 'Save on Google Drive')); await settle();
    assert.equal(h.active().o.title, 'Connect Google Drive');
    await h.click(button(h.active(), 'Sign in with Google'));
    assert.equal(h.uploads.length, 0);
    signed = true; pending = false; h.window.emit('focus');
    await opening;
    assert.match(h.confirms[0], /photos, receipts and trash/);
    assert.equal(h.uploads[0].googleDrive, true);
    const saved = { ...structuredClone(h.uploads[0]), treeId: 'sample-file-1' };
    const restored = h.ZN.mobile.restoreHandle(saved);
    assert.equal(restored.displayPath, 'Google Drive / Test file.znote.json');
    assert.equal(await restored.queryPermission(), 'granted');
    assert.equal(h.ZN.mobile.restoreHandle({ ...saved, treeId: '../unsafe' }), null);
    assert.equal(h.calls.some(c => c.method.startsWith('drive.')), false);
    assert.equal(h.window.listeners.get('focus').size, 0);
    assert.equal(h.document.listeners.get('visibilitychange').size, 0);
  });
  test(platform + ': cancelling Google sign-in stops polling and leaves the OneDrive selection untouched', async () => {
    const h = harness(platform, { google: method => ({ connected: false, authPending: method === 'google.status' }) });
    const original = h.ZN.sync.dir = { name: 'Travel', displayPath: 'OneDrive/Travel' };
    h.ZN.sourceFolder.open();
    const opening = h.click(button(h.active(), 'Open from Google Drive')); await settle();
    assert.equal(h.active().o.title, 'Connect Google Drive');
    h.active().close(); await opening;
    assert.equal(h.calls.filter(c => c.method === 'google.cancelSignIn').length, 1);
    assert.equal(h.uploads.length, 0);
    assert.equal(h.timers.size, 0);
    assert.equal(h.ZN.sync.dir, original);
  });
  test(platform + ': a refused Google upload does not write, and an empty listing suggests creation', async () => {
    const h = harness(platform, { confirm: false, google: method => method === 'google.status' ? { connected: true } : { files: [] } });
    h.ZN.ui.prompt = async () => 'Test file';
    h.ZN.sourceFolder.open();
    await h.click(button(h.active(), 'Save on Google Drive'));
    assert.equal(h.uploads.length, 0);
    await h.click(button(h.active(), 'Open from Google Drive'));
    assert.match(textOf(h.active().el), /No Z Note files found/);
    assert.match(textOf(h.active().el), /Copied PC folders/);
    assert.match(textOf(h.active().el), /Restore from backup/);
    assert.equal(h.ZN.sync.dir, null);
  });
  test(platform + ': importing a PC backup uses the local picker without starting a cloud upload', async () => {
    const h = harness(platform, { google: () => ({ connected: false }) });
    let picks = 0;
    h.ZN.settings = { pickBackupFile() { picks++; } };
    h.ZN.sourceFolder.open();
    await h.click(button(h.active(), 'Restore from backup'));
    assert.equal(picks, 1);
    assert.equal(h.uploads.length, 0);
    assert.ok(h.calls.every(c => c.method === 'google.status'));
    h.ZN.sync.dir = { name: 'Connected folder' };
    await h.click(button(h.active(), 'Restore from backup'));
    assert.equal(picks, 1);
    h.ZN.sourceFolder.open();
    await h.click(button(h.active(), 'Restore from backup'));
    assert.match(textOf(h.active().el), /Stop syncing on this device before restoring/);
    assert.equal(picks, 1);
  });
  test(platform + ': phone-first creation works even when OneDrive has no existing folders', async () => {
    const h = harness(platform); h.ZN.sourceFolder.open();
    const origin = h.active(); assert.equal(button(origin, 'Sync now').disabled, true);
    const opening = h.click(button(origin, 'Create notebook in OneDrive')); await settle();
    const picker = h.active(); assert.equal(picker.o.title, 'Create notebook in OneDrive');
    input(picker).value = 'Travel';
    await h.click(button(picker, 'Create notebook here')); await opening;
    assert.match(h.confirms[0], /OneDrive \/ Travel \/ Z Note notebook/);
    assert.match(h.confirms[0], /currently on this phone/);
    assert.deepEqual(h.calls.filter(x => x.method === 'drive.createNotebook').map(x => x.args), [{ driveId: 'drive', itemId: 'root', name: 'Travel' }]);
    assert.equal(h.uploads.length, 1); assert.equal(h.uploads[0].name, 'Travel'); assert.equal(origin.closed, true);
    assert.equal(h.ZN.awake, null); assert.equal(h.calls.some(x => x.method === 'awake.set'), false);
  });

  test(platform + ': cancelling creation confirmation sends no cloud write and keeps the existing connection', async () => {
    const h = harness(platform, { confirm: false }); h.ZN.sourceFolder.open();
    const origin = h.active(), opening = h.click(button(origin, 'Create notebook in OneDrive')); await settle();
    const picker = h.active(); await h.click(button(picker, 'Create notebook here'));
    assert.equal(h.calls.some(x => x.method === 'drive.createNotebook'), false); assert.equal(h.uploads.length, 0);
    picker.close(); await opening; assert.equal(h.ZN.sync.dir, null);
  });

  test(platform + ': an existing-name conflict keeps the picker open and never starts notebook upload', async () => {
    const h = harness(platform, { createError: new DOMException('That folder already exists. Choose another name.', 'InvalidModificationError') });
    h.ZN.sourceFolder.open(); const opening = h.click(button(h.active(), 'Create notebook in OneDrive')); await settle();
    const picker = h.active(); await h.click(button(picker, 'Create notebook here'));
    assert.equal(picker.closed, false); assert.equal(h.uploads.length, 0); assert.match(textOf(picker.el), /already exists/);
    assert.equal(h.calls.filter(x => x.method === 'drive.createNotebook').length, 1);
    picker.close(); await opening;
  });

  test(platform + ': empty folders in Open existing never offer to create or upload a notebook', async () => {
    const h = harness(platform); const pending = h.window.showDirectoryPicker().catch(e => e); await settle();
    const picker = h.active(); assert.equal(picker.o.title, 'Choose OneDrive notebook');
    assert.equal(button(picker, 'Use this folder').disabled, true); assert.match(textOf(picker.el), /No subfolders here/);
    picker.close(); assert.equal((await pending).name, 'AbortError'); assert.equal(h.uploads.length, 0);
  });

  test(platform + ': closing during folder creation cannot silently discard the result', async () => {
    let finish;
    const h = harness(platform, { create: args => new Promise(resolve => { finish = () => resolve({ mobileHandle: true, platform, treeId: 'drive!newfolder', path: [], kind: 'directory', name: args.name, displayPath: 'OneDrive/' + args.name }); }) });
    h.ZN.sourceFolder.open(); const origin = h.active(), opening = h.click(button(origin, 'Create notebook in OneDrive')); await settle();
    const picker = h.active(), saving = h.click(button(picker, 'Create notebook here')); await settle();
    input(picker).value = 'Changed after request';
    picker.close(); assert.equal(picker.closed, false); assert.match(textOf(picker.el), /Waiting for OneDrive/);
    finish(); await saving; await opening;
    assert.equal(picker.closed, true); assert.equal(h.uploads.length, 1); assert.ok(h.ZN.sync.dir);
  });

  test(platform + ': timed-out folder creation becomes dismissible with uncertainty guidance and no retry', async () => {
    const h = harness(platform, { create: () => new Promise(() => {}) });
    h.ZN.sourceFolder.open(); const opening = h.click(button(h.active(), 'Create notebook in OneDrive')); await settle();
    const picker = h.active(), saving = h.click(button(picker, 'Create notebook here')); await settle();
    const entry = [...h.timers].find(([, x]) => x.ms === 180000); assert.ok(entry); h.timers.delete(entry[0]); entry[1].fn(); await saving;
    assert.match(textOf(picker.el), /OneDrive \/ Z Note \/ Z Note notebook/); assert.match(textOf(picker.el), /may already exist/);
    picker.close(); await opening; assert.equal(picker.closed, true); assert.equal(h.uploads.length, 0);
    assert.equal(h.calls.filter(x => x.method === 'drive.createNotebook').length, 1);
  });

  test(platform + ': interrupted first upload explains partial-copy location and preserves the prior connection', async () => {
    const h = harness(platform, { uploadError: new Error('Sync again') });
    const prior = h.ZN.sync.dir = { name: 'Original' }; h.ZN.sourceFolder.open();
    const origin = h.active(), opening = h.click(button(origin, 'Create notebook in OneDrive')); await settle();
    const picker = h.active(); input(picker).value = 'Travel'; await h.click(button(picker, 'Create notebook here')); await opening;
    assert.equal(h.ZN.sync.dir, prior); assert.match(textOf(origin.el), /OneDrive\/Travel \/ Z Note notebook/);
    assert.match(textOf(origin.el), /partial copy/); assert.match(textOf(origin.el), /different new folder name/);
    assert.doesNotMatch(textOf(origin.el), /Sync again/);
  });

  test(platform + ': missing local attachments remain actionable after first-upload failure', async () => {
    const h = harness(platform, { uploadError: new Error('A required receipt is missing from this phone.') });
    h.ZN.sourceFolder.open(); const origin = h.active(), opening = h.click(button(origin, 'Create notebook in OneDrive')); await settle();
    await h.click(button(h.active(), 'Create notebook here')); await opening;
    assert.match(textOf(origin.el), /required receipt is missing/); assert.match(textOf(origin.el), /Resolve the problem above/);
    assert.equal(h.ZN.sync.dir, null);
  });

  test(platform + ': temporary status failure after sign-in recovers and opens the folder picker', async () => {
    const h = harness(platform, { connected: false, status(n, state) {
      if (n === 5) throw new Error('Temporary status transport failure');
      return { configured: true, connected: n >= 6, authPending: state.authPending };
    } });
    const pending = h.window.showDirectoryPicker().catch(e => e); await settle();
    const signIn = h.active(); assert.equal(signIn.o.title, 'Connect OneDrive');
    await h.click(button(signIn, 'Sign in with Microsoft')); await h.poll();
    assert.match(textOf(signIn.el), /Checking the connection again/);
    await h.poll(); assert.equal(signIn.closed, true); assert.equal(h.active().o.title, 'Choose OneDrive notebook');
    assert.equal(h.document.listeners.get('visibilitychange').size, 0);
    assert.equal(h.window.listeners.get('focus').size, 0);
    h.active().close(); await pending;
  });

  test(platform + ': returning to the foreground refreshes a completed sign-in without waiting for a timer', async () => {
    let complete = false;
    const h = harness(platform, { connected: false, status(_n, state) { return { configured: true, connected: complete, authPending: state.authPending }; } });
    const pending = h.window.showDirectoryPicker().catch(e => e); await settle();
    const signIn = h.active(); await h.click(button(signIn, 'Sign in with Microsoft'));
    complete = true; h.document.emit('visibilitychange'); await settle();
    assert.equal(signIn.closed, true); assert.equal(h.active().o.title, 'Choose OneDrive notebook');
    h.active().close(); await pending;
  });

  test(platform + ': closing sign-in cancels pending authentication and removes recovery listeners', async () => {
    const h = harness(platform, { connected: false }); const pending = h.window.showDirectoryPicker().catch(e => e); await settle();
    const signIn = h.active(); await h.click(button(signIn, 'Sign in with Microsoft')); signIn.close(); await settle();
    assert.equal((await pending).name, 'AbortError');
    assert.equal(h.calls.filter(x => x.method === 'drive.cancelSignIn').length, 1);
    assert.equal(h.document.listeners.get('visibilitychange').size, 0); assert.equal(h.window.listeners.get('focus').size, 0);
    assert.equal([...h.timers.values()].filter(x => x.ms <= 3000).length, 0);
  });
}

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../app/js/mobile.js'), 'utf8');
const googleSource = fs.readFileSync(path.join(__dirname, '../app/js/google-drive.js'), 'utf8');
const syncSource = fs.readFileSync(path.join(__dirname, '../app/js/sync.js'), 'utf8');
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

function events() {
  const listeners = new Map();
  return { listeners,
    addEventListener(name, fn) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn); },
    removeEventListener(name, fn) { listeners.get(name)?.delete(fn); },
    emit(name) { for (const fn of [...listeners.get(name) || []]) fn(); }
  };
}
function harness(platform, options = {}) {
  const calls = [], modals = [], confirms = [], uploads = [], timers = new Map(), meta = options.meta || new Map(), toasts = [];
  let timerID = 0;
  const document = { ...events(), visibilityState: 'visible', documentElement: { classList: { add() {} } }, getElementById: () => null };
  const window = { ...events() };
  const bridge = { postMessage(raw) {
    const message = JSON.parse(raw); calls.push(message);
    Promise.resolve().then(async () => {
      const { method, args } = message;
      if (method.startsWith('google.')) return options.google(method, args);
      throw new Error('Unexpected operation: ' + method);
    }).then(result => bridge.onmessage({ data: JSON.stringify({ id: message.id, ok: true, result }) }),
      error => bridge.onmessage({ data: JSON.stringify({ id: message.id, ok: false, error: { name: error.name, message: error.message } }) }));
  } };
  const ZN = window.ZN = { util: { h: node, debounce: fn => fn, clear: el => el.replaceChildren() }, icon: () => node('svg'),
    awake: { init() { throw new Error('Phone must not start keep-awake'); } },
    store: { on: () => () => {}, emit() {}, pages: new Map(), settings: {} }, updates: {},
    db: { get: async (_, key) => meta.get(key), put: async (_, value, key) => meta.set(key, value) },
    sync: { dir: null, statusText: () => 'Synced',
      async createNotebook(value) { uploads.push(value); if (options.uploadError) throw options.uploadError; this.dir = value; return true; },
      now() { throw new Error('Not connected yet'); } },
    ui: { toast(message) { toasts.push(message); }, async confirm(message) { confirms.push(message); return options.confirm !== false; },
      modal(o) {
        const el = node('div.modal', ...o.body || []);
        for (const b of o.buttons || []) el.append(node('button', { onclick: b.onClick || (() => modal.close()) }, b.label));
        const modal = { o, el, closed: false, close(result) { if (this.closed || o.beforeClose && o.beforeClose() === false) return; this.closed = true; if (o.onClose) o.onClose(result); } };
        modals.push(modal); return modal;
      }
    }
  };
  window.ZNoteMobileConfig = { platform, bridge };
  const context = { window, document, setInterval() {}, Blob, File, DOMException, Uint8Array, atob, btoa,
    setTimeout(fn, ms) { timers.set(++timerID, { fn, ms }); return timerID; }, clearTimeout(id) { timers.delete(id); } };
  if (options.realSync) vm.runInNewContext(syncSource, context);
  vm.runInNewContext(googleSource, context);
  vm.runInNewContext(source, context); ZN.mobile.prepare();
  const active = () => modals.filter(x => !x.closed).at(-1);
  async function click(el) { assert.ok(el); assert.equal(el.disabled, false); await el.props.onclick({ currentTarget: el, target: el }); await settle(); }
  async function poll() {
    const entry = [...timers].find(([, x]) => x.ms <= 3000);
    assert.ok(entry, 'a recovery/status poll is scheduled'); timers.delete(entry[0]); entry[1].fn(); await settle();
  }
  return { window, document, ZN, calls, modals, confirms, uploads, timers, meta, active, click, poll, toasts };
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
    assert.doesNotMatch(textOf(h.active().el), /OneDrive|Microsoft/i);
    assert.equal(h.ZN.awake, null);
    assert.equal(h.window.showDirectoryPicker, undefined);
    await h.click(button(h.active(), 'Use this phone for now'));
    assert.equal(h.meta.get(platform + 'Setup'), true);
    h.active().close();
    const settings = h.ZN.sync.pane();
    assert.deepEqual(actions(settings), rows);
    assert.doesNotMatch(textOf(settings), /OneDrive|Microsoft/i);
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
    assert.doesNotMatch(textOf(h.active().el), /OneDrive|Microsoft/i);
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
  test(platform + ': cancelling Google sign-in stops polling and keeps the previous file linked', async () => {
    const h = harness(platform, { google: method => ({ connected: false, authPending: method === 'google.status' }) });
    const original = h.ZN.sync.dir = { googleDrive: true, treeId: 'previous', name: 'Travel.znote.json', displayPath: 'Google Drive / Travel.znote.json' };
    h.ZN.sourceFolder.open();
    const opening = h.click(button(h.active(), 'Open from Google Drive')); await settle();
    assert.equal(h.active().o.title, 'Connect Google Drive');
    h.active().close(); await opening;
    assert.equal(h.calls.filter(c => c.method === 'google.cancelSignIn').length, 1);
    assert.equal(h.uploads.length, 0);
    assert.equal(h.timers.size, 0);
    assert.equal(h.window.listeners.get('focus').size, 0);
    assert.equal(h.document.listeners.get('visibilitychange').size, 0);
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
    h.ZN.sync.dir = { googleDrive: true, name: 'Connected.znote.json' };
    await h.click(button(h.active(), 'Restore from backup'));
    assert.equal(picks, 1);
    h.ZN.sourceFolder.open();
    await h.click(button(h.active(), 'Restore from backup'));
    assert.match(textOf(h.active().el), /Stop syncing on this device before restoring/);
    assert.equal(picks, 1);
  });

  test(platform + ': opening an existing Drive file waits for consent before replacing a link', async () => {
    for (const confirm of [false, true]) {
      const file = { id: 'next-file', name: 'Trip.znote.json', appProperties: { znote: 'notebook1' } };
      const h = harness(platform, { confirm, google: method => method === 'google.status' ? { connected: true } : { files: [file] } });
      const old = h.ZN.sync.dir = { googleDrive: true, treeId: 'prior-file', name: 'Original.znote.json' };
      const attached = [];
      h.ZN.sync.attach = async (dir, options) => {
        attached.push({ id: dir.treeId, existing: options.existing, google: dir.googleDrive });
        h.ZN.sync.dir = dir;
        return true;
      };
      h.ZN.sourceFolder.open();
      const panel = h.active();
      await h.click(button(panel, 'Open from existing folder'));
      const opening = h.click(button(panel, 'Open from Google Drive')); await settle();
      assert.equal(h.active().o.title, 'Open from Google Drive');
      assert.equal(h.ZN.sync.dir, old);
      await h.click(button(h.active(), file.name)); await opening;
      assert.match(h.confirms[0], /Switch to/);
      assert.deepEqual(attached, confirm ? [{ id: file.id, existing: true, google: true }] : []);
      assert.equal(h.ZN.sync.dir.treeId, confirm ? file.id : old.treeId);
      assert.deepEqual(h.calls.map(x => x.method), ['google.status', 'google.list']);
      assert.equal(h.uploads.length, 0);
    }
  });

  test(platform + ': failed first Google upload keeps the local copy and warns before retrying', async () => {
    const h = harness(platform, { uploadError: new Error('A required receipt is missing from this phone.'),
      google: method => method === 'google.status' ? { connected: true } : { files: [] } });
    h.ZN.ui.prompt = async () => 'Trip';
    await h.ZN.setup.init();
    const panel = h.active();
    await h.click(button(panel, 'Save on Google Drive'));
    assert.equal(panel.closed, false);
    assert.equal(h.ZN.sync.dir, null);
    assert.equal(h.meta.has(platform + 'Setup'), false);
    assert.equal(h.uploads.length, 1);
    assert.equal(h.uploads[0].name, 'Trip.znote.json');
    assert.match(textOf(panel.el), /required receipt is missing/);
    assert.match(textOf(panel.el), /Check Open from Google Drive before retrying/);
    assert.equal(button(panel, 'Download backup').disabled, false);
  });

  test(platform + ': Google sign-in polling resumes first-run setup and cleans up its listeners', async () => {
    let connected = false, authPending = false;
    const h = harness(platform, { google(method) {
      if (method === 'google.status') return { connected, authPending };
      if (method === 'google.signIn') { authPending = true; return {}; }
      if (method === 'google.list') return { files: [] };
      throw new Error(method);
    } });
    h.ZN.ui.prompt = async () => 'Trip';
    await h.ZN.setup.init();
    const panel = h.active(), saving = h.click(button(panel, 'Save on Google Drive')); await settle();
    await h.click(button(h.active(), 'Sign in with Google'));
    assert.equal(h.uploads.length, 0);
    connected = true; authPending = false;
    await h.poll(); await saving;
    assert.equal(h.meta.get(platform + 'Setup'), true);
    assert.equal(panel.closed, true);
    assert.equal(h.uploads.length, 1);
    assert.equal(h.ZN.sync.dir.googleDrive, true);
    assert.equal(h.window.listeners.get('focus').size, 0);
    assert.equal(h.document.listeners.get('visibilitychange').size, 0);
    assert.equal(h.timers.size, 0);
  });

  test(platform + ': managing and disconnecting a Google link consults only Google and preserves local data', async () => {
    for (const confirm of [false, true]) {
      const h = harness(platform, { confirm, realSync: true, google: () => ({ connected: true }) });
      const linked = { googleDrive: true, platform, treeId: 'kept', kind: 'directory', name: 'Trip.znote.json' };
      h.ZN.sync.dir = h.ZN.mobile.restoreHandle(linked);
      h.ZN.sync.direct = true;
      h.meta.set('syncLocation', { handle: linked, direct: true });
      h.ZN.store.pages.set('note1', { title: 'Keep this' });
      h.ZN.sourceFolder.open();
      const panel = h.active();
      const manage = walk(panel.el).find(el => el?.tag === 'details.notebook-manage');
      assert.deepEqual(h.calls, []);
      manage.open = true; manage.props.ontoggle(); await settle();
      assert.doesNotMatch(textOf(manage), /OneDrive|Microsoft/i);
      const disconnect = button(panel, 'Disconnect Google Drive');
      assert.equal(disconnect.hidden, false);
      await h.click(disconnect);
      assert.deepEqual(h.calls.map(x => x.method), confirm ? ['google.status', 'google.signOut'] : ['google.status']);
      assert.equal(h.meta.get('syncLocation').handle, confirm ? null : linked);
      assert.equal(disconnect.hidden, confirm);
      assert.equal(h.ZN.store.pages.get('note1').title, 'Keep this');
    }
  });

  test(platform + ': upgrading detaches retired folder handles once without contacting any provider', async () => {
    const old = { mobileHandle: true, platform, treeId: 'drive!old', path: [], kind: 'directory', name: 'Old', displayPath: 'OneDrive / Old' };
    const legacy = platform === 'android' ? { androidHandle: true, treeId: old.treeId, kind: old.kind, name: old.name, path: [] } : old;
    for (const legacyOnly of [true, false]) {
      const meta = new Map([['syncDir', legacy], [platform + 'Setup', true]]);
      if (!legacyOnly) meta.set('syncLocation', { handle: old, direct: true });
      const h = harness(platform, { realSync: true, meta });
      const page = { title: 'Keep this', photo: 'blob1' };
      h.ZN.store.pages.set('note1', structuredClone(page));
      assert.equal(h.ZN.mobile.restoreHandle(legacy), null);
      await h.ZN.sync.init();
      assert.equal(h.ZN.sync.dir, null);
      assert.equal(h.ZN.sync.direct, false);
      assert.equal(h.ZN.sync.state, 'none');
      assert.equal(h.ZN.sourceFolder.info().connected, false);
      assert.deepEqual(structuredClone(meta.get('syncLocation')), { handle: null, direct: false });
      assert.equal(meta.get(platform + 'Setup'), true);
      assert.deepEqual(h.ZN.store.pages.get('note1'), page);
      assert.deepEqual(h.calls, []);
      assert.equal(h.toasts.length, 1);
      assert.match(h.toasts[0], /Google Drive/);
      const reopened = harness(platform, { realSync: true, meta });
      await reopened.ZN.sync.init();
      assert.equal(reopened.ZN.sync.dir, null);
      assert.deepEqual(reopened.calls, []);
      assert.deepEqual(reopened.toasts, []);
    }
  });

  test(platform + ': the upgrade never rewrites an unreadable Google link or a desktop folder', async () => {
    for (const handle of [
      { platform, mobileHandle: true, googleDrive: true, kind: 'directory', treeId: '../invalid' },
      { platform, mobileHandle: true, googleFolder: true, kind: 'directory', treeId: '../invalid' },
      { kind: 'directory', name: 'Desktop folder' }
    ]) {
      const current = { handle, direct: true };
      const meta = new Map([['syncLocation', structuredClone(current)]]);
      const h = harness(platform, { realSync: true, meta });
      await h.ZN.sync.init();
      assert.equal(h.ZN.sync.dir, null);
      assert.equal(h.ZN.sync.direct, false);
      assert.deepEqual(meta.get('syncLocation'), current);
      assert.deepEqual(h.toasts, []);
      assert.deepEqual(h.calls, []);
    }
  });

  test(platform + ': upgrading keeps a valid Google connection even with a retired syncDir', async () => {
    const current = { handle: { mobileHandle: true, googleDrive: true, platform, kind: 'directory',
      treeId: 'existing-file', name: 'Trip.znote.json' }, direct: true };
    const meta = new Map([['syncLocation', structuredClone(current)], ['syncDir', { mobileHandle: true, platform }]]);
    const h = harness(platform, { realSync: true, meta, google: () => ({ connected: false }) });
    await h.ZN.sync.init();
    assert.deepEqual(meta.get('syncLocation'), current);
    assert.equal(h.ZN.sync.dir.googleDrive, true);
    assert.equal(h.ZN.sync.dir.treeId, 'existing-file');
    assert.equal(h.ZN.sync.direct, true);
    assert.equal(h.ZN.sync.state, 'locked');
    assert.equal(h.ZN.sourceFolder.info().notebookPath, 'Google Drive / Trip.znote.json');
    assert.deepEqual(h.calls.map(x => x.method), ['google.status']);
    assert.deepEqual(h.toasts, []);
  });
}

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

// Small DOM stand-ins: exercise setup decisions and persistence without
// opening native folder pickers or reading any real notebook files.
class Element {
  constructor(selector, props, children) {
    this.selector = selector;
    this.tag = selector.split(/[.#]/)[0];
    this.classes = selector.split('.').slice(1);
    this.children = children.flat(Infinity).filter(x => x != null && x !== false);
    Object.assign(this, props || {});
    this.classList = { add() {}, remove() {} };
    this.attributes = {};
    this.inert = false;
    this.isConnected = true;
  }
  append(...children) { this.children.push(...children); }
  setAttribute(key, value) { this.attributes[key] = value; }
  get textContent() { return this.text || this.children.map(c => c instanceof Element ? c.textContent : String(c)).join(''); }
  set textContent(value) { this.text = value; }
  all() { return this.children.flatMap(c => c instanceof Element ? [c, ...c.all()] : []); }
  querySelectorAll(selector) {
    return this.all().filter(e => selector.startsWith('.') ? e.classes.includes(selector.slice(1))
      : selector === 'button:not(:disabled)' ? e.tag === 'button' && !e.disabled : e.tag === selector);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  focus() { if (this.document) this.document.activeElement = this; }
}

function harness(options = {}) {
  let current = null, opened = 0;
  const writes = [], messages = [], reads = [], meta = new Map();
  if (options.saved) meta.set('setup', options.saved);
  const app = new Element('div#app', {}, []);
  const events = new Map();
  const document = {
    activeElement: app,
    getElementById: () => app,
    querySelectorAll: () => current ? [current.el] : [],
    addEventListener: (name, fn) => events.set(name, fn),
    removeEventListener: (name, fn) => { if (events.get(name) === fn) events.delete(name); }
  };
  function h(selector, props, ...children) {
    if (props == null) props = {};
    else if (typeof props !== 'object' || props instanceof Element || Array.isArray(props)) {
      children.unshift(props); props = {};
    }
    const el = new Element(selector, props, children);
    el.document = document;
    return el;
  }
  const sync = {
    supported: options.supported !== false,
    dir: options.linked ? { name: 'Existing folder' } : null,
    statusText: () => 'ready', state: 'none', calls: 0, existingCalls: 0, unlinks: 0,
    async link() { this.calls++; if (this.onLink) return this.onLink(); this.dir = { name: 'Selected folder' }; this.state = 'ready'; return true; },
    async openExisting() { this.existingCalls++; this.direct = true; this.dir = { name: 'Z Note notebook' }; this.state = 'ready'; return true; },
    async unlink() { this.unlinks++; this.dir = null; this.state = 'none'; }
  };
  const db = {
    failWrite: false,
    async get(store, key) { reads.push([store, key]); return meta.get(key); },
    async put(store, value, key) {
      if (this.failWrite) throw new Error('Storage full');
      writes.push({ store, value, key }); meta.set(key, value);
    }
  };
  const ZN = {
    store: { memoryOnly: !!options.memoryOnly, live: () => [], on: () => () => {}, emit() {} }, db, sync,
    settings: { download: async () => messages.push('download'), pickBackupFile: () => messages.push('restore') },
    desktopDrive: options.drive,
    util: { h }, icon: () => h('svg'),
    ui: {
      toast: msg => messages.push(msg),
      modal(o) {
        opened++;
        const el = h('div.modal', {}, h('h2.modal-title', o.title), o.body);
        current = { el, close: async () => { current = null; await o.onClose?.(); } };
        return current;
      }
    }
  };
  const session = new Map(options.restored ? [['zn.restoredOnce', '1']] : []);
  const env = { window: { ZN }, sessionStorage: { getItem: key => session.get(key), removeItem: key => session.delete(key) }, document, console };
  for (const name of ['source-folder', 'setup']) vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, '../app/js/' + name + '.js'), 'utf8'), env);
  return {
    setup: ZN.setup, session, sync, db, app, writes, messages, reads, meta, events,
    get modal() { return current; }, get opened() { return opened; },
    button(label) { return current.el.querySelectorAll('button').find(b => b.textContent === label); },
    get status() { return current.el.querySelector('.notebook-status').textContent; }
  };
}

const labels = ['Download backup', 'Restore from backup', 'Open from existing folder', 'Save to local folder', 'Save on Google Drive'];
test('first visit has exactly five actions, no network or picker until the user acts', async () => {
  const h = harness();
  await h.setup.init(); await h.setup.init();
  assert.equal(h.opened, 1);
  assert.deepEqual(Array.from(h.modal.el.querySelectorAll('button'), el => el.textContent), labels);
  assert.equal(h.sync.existingCalls, 0);
  assert.equal(h.sync.calls, 0);
  assert.equal(h.writes.length, 0);
  await h.button(labels[0]).onclick();
  await h.button(labels[1]).onclick();
  assert.deepEqual(h.messages, ['download', 'restore']);
  assert.equal(h.sync.unlinks, 0);
});

test('existing linked folders and completed setup skip the first-run dialog', async () => {
  for (const options of [{ linked: true }, { saved: { version: 1, mode: 'browser' } }]) {
    const h = harness(options); await h.setup.init(); assert.equal(h.opened, 0);
  }
});

test('successful restore reopens the five actions once even with prior setup', async () => {
  const h = harness({ restored: true, saved: { version: 1 } });
  await h.setup.init();
  assert.match(h.status, /Backup restored/);
  assert.equal(h.session.size, 0);
  assert.ok(h.button('Save on Google Drive'));
  await h.modal.close(); await h.setup.init();
  assert.equal(h.opened, 1);
});

test('open existing goes straight to folder selection and leaves Drive save in reach', async () => {
  const h = harness();
  await h.setup.init();
  const reading = h.button(labels[2]).onclick();
  assert.equal(h.sync.existingCalls, 1);
  assert.equal(h.sync.calls, 0);
  await reading;
  assert.match(h.status, /Notebook opened/);
  assert.ok(h.button(labels[4]));
  await h.modal.close();
  assert.equal(h.meta.get('setup').mode, 'folder');
});

test('cancelling the folder picker preserves storage and allows retry', async () => {
  const h = harness(); await h.setup.init();
  h.sync.openExisting = async () => { throw Object.assign(new Error('Cancel'), { name: 'AbortError' }); };
  await h.button(labels[2]).onclick();
  assert.equal(h.status, '');
  assert.equal(h.writes.length, 0);
  assert.equal(h.button(labels[2]).disabled, false);
  assert.equal(h.sync.dir, null);
});

test('closing uses this browser without altering notes or opening a picker', async () => {
  const h = harness(); await h.setup.init(); await h.modal.close(); await h.setup.init();
  assert.equal(h.opened, 1);
  assert.equal(h.meta.get('setup').mode, 'browser');
  assert.equal(h.sync.unlinks, 0);
});

test('local save can be cancelled or retried and reports success after the new folder is ready', async () => {
  const h = harness();
  await h.setup.init();
  const save = h.button(labels[3]);
  h.sync.saveLocal = async () => false;
  await save.onclick(); assert.equal(h.status, '');
  h.sync.saveLocal = async () => { throw Object.assign(new Error('Cancel'), { name: 'AbortError' }); };
  await save.onclick(); assert.equal(h.status, '');
  h.sync.saveLocal = async () => { throw new Error('Cannot write here'); };
  await save.onclick(); assert.equal(h.status, 'Cannot write here');
  assert.equal(save.disabled, false);
  h.sync.saveLocal = async () => true;
  await save.onclick(); assert.match(h.status, /Saved to your local folder/);
  assert.equal(h.sync.existingCalls, 0);
});

test('Drive Save disables concurrent actions and only announces success after completion', async () => {
  let finish, calls = 0;
  const h = harness({ drive: { async save(progress) {
    calls++; progress('Signing in…'); return new Promise(resolve => { finish = resolve; });
  } } });
  await h.setup.init();
  const save = h.button(labels[4]);
  const pending = save.onclick();
  assert.equal(h.status, 'Signing in…');
  assert.equal(h.modal.el.querySelectorAll('button').every(b => b.disabled), true);
  await save.onclick(); await h.button(labels[2]).onclick();
  assert.equal(calls, 1); assert.equal(h.sync.existingCalls, 0);
  finish(true); await pending;
  assert.match(h.status, /Saved on Google Drive.*iPhone/);
  assert.equal(save.disabled, false);
});

test('a failed save displays its error, keeps the connection and can be retried', async () => {
  const h = harness({ drive: { async save() { throw new Error('Offline'); } } });
  await h.setup.init(); await h.button(labels[2]).onclick();
  const folder = h.sync.dir;
  await h.button(labels[4]).onclick();
  assert.equal(h.status, 'Offline');
  assert.equal(h.sync.dir, folder);
  assert.equal(h.button(labels[4]).disabled, false);
});

test('unsupported browsers explain local folder and launcher requirements on demand', async () => {
  const h = harness({ supported: false }); await h.setup.init();
  await h.button(labels[2]).onclick(); assert.match(h.status, /Chrome or Edge/);
  await h.button(labels[4]).onclick(); assert.match(h.status, /Z Note.exe/);
  assert.equal(h.sync.calls, 0);
  assert.equal(h.sync.existingCalls, 0);
});

test('blocked storage offers backup and never writes a setup preference or restores', async () => {
  const h = harness({ memoryOnly: true }); await h.setup.init();
  assert.match(h.status, /Temporary session/);
  await h.button(labels[1]).onclick(); assert.match(h.status, /storage enabled/);
  await h.button(labels[0]).onclick(); assert.deepEqual(h.messages, ['download']);
  await h.modal.close(); assert.equal(h.writes.length, 0);
});

/* Z Note · visible notebook location and an optional, device-local path label */
(function () {
  'use strict';
  const ZN = window.ZN, S = ZN.store, db = ZN.db, h = ZN.util.h;
  const KEY = 'sourceFolderPath', SUB = 'Z Note notebook';
  let current = null, saved = null, version = 0, initialized = false, watching = false, control = null;
  let writes = Promise.resolve();
  const dir = () => ZN.sync && ZN.sync.dir;
  const isGoogle = handle => !!(handle?.googleFolder || handle?.googleDrive);

  function normalize(value) {
    let path = String(value || '').trim();
    if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1).trim();
    if (!path || /[\x00-\x1f\x7f]/.test(path)) throw new Error('Paste the full path of the selected folder.');
    if (/^[a-z]:[\\/]/i.test(path)) {
      path = path.replace(/\//g, '\\');
      return path.replace(/\\+$/, '') + (/^[a-z]:\\*$/i.test(path) ? '\\' : '');
    }
    if (/^\\\\[^\\/]+[\\/][^\\/]+/.test(path)) return path.replace(/\//g, '\\').replace(/\\+$/, '');
    if (path.startsWith('/') && !path.startsWith('//')) return path.replace(/\/+$/, '') || '/';
    throw new Error('Use a full path, such as C:\\Notes, not a web address or a relative path.');
  }
  function info() {
    const handle = dir();
    if (!handle) return { connected: false, folderName: '', parentPath: '', notebookPath: S.memoryOnly ? 'Temporary session (not saved)' : 'Browser storage only', fullPath: false };
    if (isGoogle(handle)) {
      const file = !!handle.googleDrive;
      const notebookPath = file ? 'Google Drive / ' + handle.name : 'Google Drive / My Drive / ' + SUB;
      return { connected: true, google: true, file, folderName: file ? handle.name : SUB, parentPath: notebookPath, notebookPath, fullPath: true, direct: true };
    }
    const fullPath = !!(saved && saved.handle === handle);
    const parentPath = fullPath ? saved.path : handle.name;
    const direct = !!(ZN.sync && ZN.sync.direct);
    const separator = fullPath && !parentPath.startsWith('/') ? '\\' : '/';
    const notebookPath = direct ? (fullPath ? parentPath : '… / ' + handle.name) : fullPath
      ? parentPath.replace(/[\\/]+$/, '') + separator + SUB
      : '… / ' + handle.name + ' / ' + SUB;
    return { connected: true, folderName: handle.name, parentPath, notebookPath, fullPath, direct };
  }
  function paint() {
    if (control) {
      const value = info();
      control.querySelector('.source-folder-value').textContent = value.notebookPath;
      control.title = value.notebookPath + ' · Right-click for connection options';
      control.setAttribute('aria-label', 'Source folder: ' + value.notebookPath + '. Open sync and backup. Right-click for connection options.');
    }
    S.emit('sourcefolder');
  }
  async function refresh() {
    const handle = current = dir(), attempt = ++version;
    saved = null;
    paint();
    if (!handle || isGoogle(handle) || S.memoryOnly) return;
    try {
      const record = await db.get('meta', KEY);
      if (!record || !record.handle || typeof record.path !== 'string') return;
      const path = normalize(record.path);
      const same = handle === record.handle || (typeof handle.isSameEntry === 'function' && await handle.isSameEntry(record.handle));
      // Folder names are not identities. Two folders can have the same name.
      if (same && attempt === version && handle === dir()) saved = { handle, path };
    } catch (_) { /* Folder location remains visible if the optional label cannot be restored. */ }
    if (attempt === version) paint();
  }
  function write(task) {
    const result = writes.then(task);
    writes = result.catch(() => {});
    return result;
  }
  function setPath(value) {
    let path;
    try { path = normalize(value); } catch (e) { return Promise.reject(e); }
    const handle = dir(), attempt = ++version;
    if (!handle) return Promise.reject(new Error('Connect a source folder first.'));
    if (isGoogle(handle)) return Promise.reject(new Error('This Google Drive notebook has a fixed location.'));
    if (S.memoryOnly) return Promise.reject(new Error('This browser cannot remember a folder path in this session.'));
    return write(async () => {
      if (handle !== dir()) throw new Error('The source folder changed. Open its details again.');
      await db.put('meta', { handle, path }, KEY);
      if (handle !== dir() || attempt !== version) throw new Error('The source folder changed. Open its details again.');
      saved = { handle, path };
      current = handle;
      paint();
    });
  }
  function clearPath() {
    const attempt = ++version;
    return write(async () => {
      if (!S.memoryOnly) await db.del('meta', KEY);
      if (attempt === version) { saved = null; paint(); }
    });
  }
  function ensureWatching() {
    if (watching) return;
    watching = true;
    S.on('sync', () => { if (current !== dir()) refresh(); else paint(); });
  }
  function button() {
    ensureWatching();
    if (!control) control = h('button.source-folder', {
      type: 'button', onclick: () => open(), 'aria-haspopup': 'dialog',
      oncontextmenu: e => { e.preventDefault(); connectionMenu(e.currentTarget); }
    },
      ZN.icon('folder', 16), h('span.source-folder-text', h('span.source-folder-label', 'Source folder'), h('span.source-folder-value')));
    paint();
    return control;
  }
  function sharedLocation(value) {
    if (value.google || !value.connected || !value.fullPath) return '';
    const parts = value.notebookPath.split(/[\\/]+/);
    const root = parts.findIndex(part => /^OneDrive(?: - .+)?$/i.test(part));
    if (root < 0) return '';
    return 'Inside ' + parts[root] + ': ' + (parts.slice(root + 1).join('/') || '(root folder)');
  }
  function syncInstructions() {
    const value = info();
    if (!value.connected || !value.fullPath) return '';
    if (value.google) return [
      value.notebookPath,
      'Use the same Google account on both devices. Google Drive for desktop is optional.',
      'On Windows, open Z Note.exe → right-click Source folder → ' + (value.file ? 'Open from Google Drive.' : 'Open PC folder in Google Drive.'),
      value.file ? 'On a compatible phone, choose Cloud sync → Open from Google Drive and select the same file.'
        : 'On iPhone, choose Cloud sync → Open PC folder in Google Drive.',
      'Sync and wait for it to finish before switching devices. Sync again on the other device before editing.'
    ].join('\n');
    const location = sharedLocation(value);
    return [
      'Z Note notebook',
      'Folder on this PC: ' + value.notebookPath,
      location,
      location ? 'On another PC, find this location inside the same OneDrive account. Its drive letter and user folder may differ.'
        : 'On another PC, locate the same notebook in your shared folder. The local path may differ.',
      '1. Click Sync on this PC and wait for OneDrive or your shared-folder service to finish.',
      '2. In Z Note on the other PC, choose Open from existing folder and select that same notebook folder. Allow folder access when prompted.',
      '3. Click Sync on the other PC. Sync and wait for the folder service before switching PCs again.'
    ].filter(Boolean).join('\n');
  }
  /* A stable path panel: normal sync status refreshes must not erase a draft. */
  function pathPanel() {
    let bound = dir(), dirty = false, busy = false, editing = !info().fullPath;
    const pathBox = h('div.source-path', { tabindex: '0', 'aria-label': 'Connected notebook folder path' });
    const hint = h('p.set-note');
    const shared = h('div.source-path-shared');
    const otherPC = h('p.set-note');
    const status = h('p.set-note', { role: 'status', 'aria-live': 'polite' });
    const input = h('input.input', { type: 'text', placeholder: 'C:\\Users\\Your name\\Documents\\Z Note', spellcheck: 'false', autocomplete: 'off' });
    input.addEventListener('input', () => { dirty = true; status.textContent = ''; });
    const save = h('button.btn.sm', { type: 'button', onclick: async () => {
      if (busy) return;
      if (bound !== dir()) { render(); status.textContent = 'The connected folder changed. Enter its full path below.'; return; }
      busy = true; render();
      try {
        await setPath(input.value);
        dirty = false; editing = false;
        status.textContent = 'Full path saved on this PC. The connected folder has not changed.';
      } catch (error) { status.textContent = error.message || String(error); }
      finally { busy = false; render(); }
    } }, 'Save full path');
    const copy = h('button.btn.sm', { type: 'button', onclick: async () => {
      const latest = info();
      if (!latest.connected || !latest.fullPath) { render(); return; }
      try { await navigator.clipboard.writeText(latest.notebookPath); status.textContent = 'Full notebook path copied.'; }
      catch (_) { status.textContent = 'Select the path above and copy it with Ctrl+C.'; }
    } }, 'Copy path');
    const copyInstructions = h('button.btn.sm', { type: 'button', onclick: async () => {
      const instructions = syncInstructions();
      if (!instructions) { render(); return; }
      try { await navigator.clipboard.writeText(instructions); status.textContent = 'Notebook location and sync instructions copied.'; }
      catch (_) { status.textContent = 'Could not copy automatically. Select and copy the folder location above.'; }
    } }, 'Copy sync instructions');
    const edit = h('button.btn.sm.quiet', { type: 'button', onclick: () => { editing = !editing; render(); if (editing) input.focus(); } }, 'Edit path');
    const label = h('span', 'Selected folder’s full path');
    const editor = h('div.source-path-edit', h('label.source-path-label', label, input), save);
    const title = h('b');
    const panel = h('div.source-path-summary', title, pathBox, hint,
      h('div.set-actions', copy, copyInstructions, edit), shared, otherPC, editor, status);
    function render() {
      const value = info(), handle = dir();
      if (bound !== handle) { bound = handle; dirty = false; editing = !value.fullPath; status.textContent = ''; }
      title.textContent = value.file ? 'Google Drive file' : value.google ? 'Google Drive folder' : 'Folder on this PC';
      pathBox.textContent = value.connected ? value.notebookPath : 'No source folder connected';
      if (!dirty) input.value = value.fullPath ? value.parentPath : '';
      hint.textContent = value.file ? 'On another device, choose Open from Google Drive with the same Google account and select this file.'
        : value.google ? 'On iPhone, choose Cloud sync → Open PC folder in Google Drive with the same Google account.'
        : !value.connected ? 'Choose a sync folder below to keep a folder copy of your notebook.'
        : value.fullPath ? 'Saved full path on this PC. If you move or rename this folder, edit the displayed path here.'
        : 'Full path not saved yet. Browsers hide it; copy the selected folder’s address from File Explorer and paste it below once.';
      shared.textContent = sharedLocation(value);
      shared.hidden = !shared.textContent;
      otherPC.hidden = !value.fullPath || !!value.google;
      otherPC.textContent = value.google ? '' : shared.textContent
        ? 'On another PC, find this location inside the same OneDrive account. The drive letter and user folder may differ. Use Open from existing folder to connect it there.'
        : 'On another PC, use Open from existing folder and select the same notebook in your shared folder. Its local path may differ.';
      label.textContent = 'Full path of selected folder “' + value.folderName + '”';
      copy.disabled = !value.fullPath;
      copyInstructions.disabled = !value.fullPath;
      edit.hidden = !value.fullPath || !!value.google;
      edit.textContent = editing ? 'Hide path editor' : 'Edit path';
      editor.hidden = !!value.google || !value.connected || value.fullPath && !editing && !dirty;
      input.disabled = busy || S.memoryOnly;
      save.disabled = busy || S.memoryOnly || !value.connected;
    }
    render();
    const off = S.on('sourcefolder', () => { if (panel.isConnected) render(); else off(); });
    return panel;
  }
  // A single copy of these controls serves setup, the sidebar and settings.
  let working = false;
  function actions(message = '') {
    ensureWatching();
    const source = h('div.notebook-location');
    const summary = h('p.set-note');
    const status = h('p.set-note.notebook-status', { role: 'status', 'aria-live': 'polite' });
    const show = text => { status.textContent = text; };
    const update = () => {
      const location = info();
      source.textContent = location.notebookPath;
      const count = S.live().filter(p => p.type !== 'notebook').length;
      summary.textContent = count + (count === 1 ? ' page' : ' pages') +
        (location.connected ? ' · ' + ZN.sync.statusText() : S.memoryOnly ? ' · Download a backup before closing' : ' · Saved on this PC');
    };
    const buttons = [];
    function action(label, icon, fn, style = '') {
      const button = h('button.btn.notebook-action' + style, {
        type: 'button', onclick: async () => {
          if (working) return;
          working = true;
          buttons.forEach(b => { b.disabled = true; });
          status.classList?.remove('error');
          show('');
          try {
            // Native file pickers must run directly from the click.
            await fn();
          } catch (err) {
            if (err.name !== 'AbortError') {
              const text = err.message || String(err);
              status.classList?.add('error');
              show(text);
              if (!status.isConnected) ZN.ui.toast(text, { error: true, ms: 8000 });
            } else show('');
          } finally {
            working = false;
            buttons.forEach(b => { b.disabled = false; });
            update();
          }
        }
      }, ZN.icon(icon, 19), h('span', label));
      buttons.push(button);
      return button;
    }
    const panel = h('div.notebook-panel', source, summary,
      h('div.notebook-actions',
        action('Download backup', 'download', async () => {
          show('Preparing your backup…');
          await ZN.settings.download();
          show('Check Downloads for the saved backup.');
        }),
        action('Restore from backup', 'upload', () => {
          if (S.memoryOnly) throw new Error('Open a regular browser window with storage enabled before restoring.');
          ZN.settings.pickBackupFile();
        }),
        action('Open from existing folder', 'folder', async () => {
          if (S.memoryOnly || !ZN.sync.supported) throw new Error('To open a folder, use Z Note.exe in a regular Chrome or Edge window.');
          if (await ZN.sync.openExisting()) show('Notebook opened. Changes sync to this folder.');
        }, '.notebook-open'),
        action('Save to local folder', 'localSave', async () => {
          show('Choose a location for your Z Note notebook folder…');
          if (!await ZN.sync.saveLocal()) { show(''); return; }
          const text = 'Saved to your local folder. Future edits will sync here.';
          show(text);
          if (!status.isConnected) ZN.ui.toast(text);
        }),
        action('Save on Google Drive', 'cloudSave', async () => {
          if (S.memoryOnly) throw new Error('Download a backup first. This browser cannot save your connection.');
          if (!ZN.desktopDrive?.save) throw new Error('Open the latest Windows version using Z Note.exe to save on Google Drive.');
          show('Connecting to Google Drive…');
          const done = await ZN.desktopDrive.save(show);
          if (!done) { show(''); return; }
          const text = 'Saved on Google Drive. On iPhone, choose Cloud sync → Open from Google Drive and select this file.';
          show(text);
          if (!status.isConnected) ZN.ui.toast(text, { ms: 7000 });
        }, '.primary')
      ), status);
    show(message);
    update();
    for (const event of ['tree', 'sourcefolder']) {
      const off = S.on(event, () => { if (panel.isConnected) update(); else off(); });
    }
    return panel;
  }

  function open(message = '', onClose) {
    return ZN.ui.modal({ title: 'Sync & backup', width: 550,
      body: [actions(message)], onClose });
  }

  // Secondary connection management stays on the sidebar's context menu.
  // In particular, people with existing Drive connections can always sign out.
  function connectionMenu(anchor) {
    const entries = [], source = dir(), drive = ZN.desktopDrive;
    const item = (label, fn) => entries.push({ label, onClick: async () => {
      if (working) return;
      working = true;
      const progress = text => ZN.ui.toast(text);
      try { await fn(progress); }
      catch (err) { if (err.name !== 'AbortError') ZN.ui.toast(err.message || String(err), { error: true, ms: 8000 }); }
      finally { working = false; }
    } });
    if (source) {
      item('Location details', () => ZN.ui.modal({ title: 'Notebook location', body: [pathPanel()] }));
      item('Stop syncing on this PC', async () => {
        if (source !== dir()) return;
        await ZN.sync.unlink();
        ZN.ui.toast('Sync stopped. Your local and synced copies are still available.');
      });
    }
    if (drive && !S.memoryOnly) {
      item('Open from Google Drive', async progress => {
        if (await drive.choose(false, progress)) ZN.ui.toast('Google Drive file connected.');
      });
      item('Open PC folder in Google Drive', async progress => {
        if (await drive.openFolder(progress)) ZN.ui.toast('Google Drive folder connected.');
      });
      item('Sign out of Google Drive', async () => {
        if (!await ZN.ui.confirm('Sign out of Google Drive on this PC? This stops Drive sync and keeps your local and Drive copies.',
          { title: 'Sign out of Google Drive?', ok: 'Sign out' })) return;
        await ZN.sync.signOutGoogle(source);
        ZN.ui.toast('Signed out of Google Drive.');
      });
    }
    if (entries.length) ZN.ui.menu(anchor, entries);
  }
  async function init() {
    if (initialized) return;
    initialized = true;
    ensureWatching();
    await refresh();
  }
  ZN.sourceFolder = { init, refresh, info, setPath, clearPath, button, pathPanel, actions, connectionMenu, syncInstructions, open };
})();

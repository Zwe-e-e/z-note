/* Shared mobile UI and file handles. Native hosts enforce origin and selected-folder access. */
(function () {
  'use strict';
  const ZN = window.ZN, U = ZN.util, h = U.h, config = window.ZNoteMobileConfig;
  const bridge = config && config.bridge;
  const platform = config && config.platform, platformName = platform === 'ios' ? 'iPhone' : 'Android';
  if (!bridge || typeof bridge.postMessage !== 'function' || !['android', 'ios'].includes(platform)) return;
  const pending = new Map(), CHUNK = 196608, MAX_FILE = 100 * 1024 * 1024;
  let sequence = 0;
  function request(method, args, timeout) {
    return new Promise((resolve, reject) => {
      const id = platform + (++sequence);
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new DOMException(method === 'drive.createNotebook' ? 'OneDrive did not confirm folder creation. The folder may already exist. Check OneDrive before creating another folder.' : 'The operation did not finish. Check your connection and try again.', 'TimeoutError'));
      }, timeout || 180000);
      pending.set(id, { resolve, reject, timer });
      try { bridge.postMessage(JSON.stringify({ id, method, args: args || {} })); }
      catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
    });
  }
  bridge.onmessage = event => {
    let message;
    try { message = JSON.parse(event.data); } catch (_) { return; }
    const work = pending.get(message.id);
    if (!work) return;
    clearTimeout(work.timer); pending.delete(message.id);
    if (message.ok) work.resolve(message.result);
    else work.reject(new DOMException(message.error && message.error.message || 'The operation failed.', message.error && message.error.name || 'OperationError'));
  };
  const bytes64 = bytes => {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(binary);
  };
  const from64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
  const google = ZN.createGoogleDrive && ZN.createGoogleDrive({ request, platform, bytes64, from64, CHUNK, MAX_FILE });
  const filename = name => {
    if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[\\/\u0000-\u001f]/.test(name)) throw new TypeError('Invalid folder or file name.');
    return name;
  };
  const pathArgs = handle => ({ treeId: handle.treeId, path: handle.path.slice() });
  class MobileHandle {
    constructor(value) {
      this.mobileHandle = true;
      this.platform = platform;
      if (platform === 'android') this.androidHandle = true;
      this.treeId = value.treeId;
      this.path = (value.path || []).slice();
      this.kind = value.kind;
      this.name = value.name;
      this.displayPath = value.displayPath || '';
    }
    async queryPermission() { return (await request('drive.status')).connected ? 'granted' : 'prompt'; }
    async requestPermission() { await accountDialog(); return this.queryPermission(); }
    async isSameEntry(other) {
      return !!other && isHandle(other) && other.treeId === this.treeId && JSON.stringify(other.path) === JSON.stringify(this.path);
    }
    async getDirectoryHandle(name, options) {
      const args = { treeId: this.treeId, path: this.path.concat(filename(name)) };
      let info;
      try { info = await request('drive.stat', args); }
      catch (error) {
        if (error.name !== 'NotFoundError' || !options || !options.create) throw error;
        info = await request('drive.mkdir', Object.assign(pathArgs(this), { name }));
      }
      if (info.kind !== 'directory') throw new DOMException('That entry is not a folder.', 'TypeMismatchError');
      return new MobileHandle(Object.assign({}, info, args));
    }
    async getFileHandle(name, options) {
      const args = { treeId: this.treeId, path: this.path.concat(filename(name)) };
      let info;
      try { info = await request('drive.stat', args); }
      catch (error) {
        if (error.name !== 'NotFoundError' || !options || !options.create) throw error;
        info = { name, kind: 'file' }; // Native writes create it only on close.
      }
      if (info.kind !== 'file') throw new DOMException('That entry is not a file.', 'TypeMismatchError');
      return new MobileHandle(Object.assign({}, info, args));
    }
    async *entries() {
      const result = await request('drive.list', pathArgs(this));
      for (const entry of result.entries) {
        const item = new MobileHandle(Object.assign({}, entry, { treeId: this.treeId, path: this.path.concat(entry.name) }));
        yield [item.name, item];
      }
    }
    async removeEntry(name) { await request('drive.remove', { treeId: this.treeId, path: this.path.concat(filename(name)) }); }
    async getFile() {
      const chunks = []; let offset = 0, info;
      do {
        info = await request('drive.read', Object.assign(pathArgs(this), { offset, length: CHUNK, etag: info && info.etag }));
        if (info.size > MAX_FILE) throw new DOMException('This file exceeds the 100 MB mobile file limit.', 'QuotaExceededError');
        const chunk = from64(info.base64 || ''); chunks.push(chunk);
        if (!info.eof && (!chunk.length || info.nextOffset !== offset + chunk.length)) throw new Error('The file could not be read completely.');
        offset += chunk.length;
      } while (!info.eof);
      if (offset !== info.size) throw new Error('The file changed while it was being read. Sync again.');
      return new File(chunks, this.name, { type: info.mime || '', lastModified: info.lastModified || 0 });
    }
    async createWritable() {
      let blob = null, closed = false;
      return {
        write: async value => {
          if (closed) throw new DOMException('This file writer is closed.', 'InvalidStateError');
          blob = value instanceof Blob ? value : new Blob([value]);
          if (blob.size > MAX_FILE) throw new DOMException('This file exceeds the 100 MB mobile file limit.', 'QuotaExceededError');
        },
        close: async () => {
          if (closed || !blob) throw new DOMException('No file data is ready to save.', 'InvalidStateError');
          closed = true;
          const write = await request('drive.writeBegin', Object.assign(pathArgs(this), { size: blob.size }));
          try {
            for (let offset = 0; offset < blob.size; offset += CHUNK) {
              await request('drive.writeChunk', { writeId: write.writeId, offset, base64: bytes64(new Uint8Array(await blob.slice(offset, offset + CHUNK).arrayBuffer())) });
            }
            await request('drive.writeCommit', { writeId: write.writeId });
          } catch (error) {
            await request('drive.writeAbort', { writeId: write.writeId }).catch(() => {});
            throw error;
          }
        }
      };
    }
  }
  function isHandle(value) {
    return !!value && ((value.mobileHandle === true && value.platform === platform) ||
      (platform === 'android' && value.androidHandle === true && !value.platform));
  }
  function restoreHandle(value) {
    if (value && (value.googleDrive || value.googleFolder)) return google ? google.restore(value) : null;
    if (!isHandle(value) || typeof value.treeId !== 'string' || !Array.isArray(value.path) || !['directory', 'file'].includes(value.kind)) return null;
    value.path.forEach(filename);
    return new MobileHandle(value);
  }
  const failText = error => error && error.message || 'The operation could not finish.';
  let accountPanel = null;
  async function accountDialog() {
    if (accountPanel) return accountPanel;
    accountPanel = new Promise((resolve, reject) => {
      let dialog, timer, finished = false, busy = false, editing = false, checking = false, refreshAgain = false;
      const status = h('p.set-note', { role: 'status' });
      const clientId = h('input.input', { type: 'text', placeholder: 'Application (client) ID', autocomplete: 'off', spellcheck: false, 'aria-label': 'Microsoft application client ID' });
      const configuration = h('div.set-group',
        h('p.set-note', 'Enter Z Note’s Microsoft application ID once. Use the public Application (client) ID, never a client secret.'), clientId,
        h('p.set-note', 'The registration must allow personal and organization accounts and use this mobile redirect: ' + config.redirectURI));
      const schedule = delay => { clearTimeout(timer); if (!finished) timer = setTimeout(refresh, delay); };
      const resumed = () => { if (document.visibilityState !== 'hidden') refresh(); };
      const cleanup = () => {
        clearTimeout(timer);
        document.removeEventListener('visibilitychange', resumed);
        window.removeEventListener('focus', resumed);
      };
      async function refresh() {
        if (finished) return;
        if (checking) { refreshAgain = true; return; }
        checking = true; clearTimeout(timer);
        try {
          const state = await request('drive.status');
          if (finished) return;
          if (state.connected) { finished = true; cleanup(); dialog.close(); resolve(state); return; }
          configuration.hidden = state.configured && !editing;
          if (!clientId.value && state.clientId) clientId.value = state.clientId;
          status.textContent = state.error || (state.authPending ? 'Finish signing in with Microsoft in your browser, then return here.' : 'Sign in to choose your existing OneDrive notebook.');
          signIn.disabled = busy || state.authPending;
          if (state.authPending) schedule(1500);
        } catch (error) {
          if (!finished) {
            status.textContent = failText(error) + ' Checking the connection again…';
            signIn.disabled = busy; schedule(3000);
          }
        } finally {
          checking = false;
          if (refreshAgain && !finished) { refreshAgain = false; schedule(0); }
        }
      }
      const signIn = h('button.btn.primary', { type: 'button', onclick: async () => {
        if (busy) return;
        busy = true; signIn.disabled = true;
        try {
          const current = await request('drive.status');
          if (!current.configured || editing) await request('drive.configure', { clientId: clientId.value.trim() });
          await request('drive.signIn');
        } catch (error) { status.textContent = failText(error); busy = false; signIn.disabled = false; return; }
        busy = false; refresh();
      } }, 'Sign in with Microsoft');
      dialog = ZN.ui.modal({ title: 'Connect OneDrive', width: 560, body: [
        h('p.modal-text', 'Sign in to the OneDrive account where you want to keep your notebook. To open a PC notebook, use the account containing that folder. Your password is entered only on Microsoft’s sign-in page.'),
        configuration, status, signIn,
        h('button.btn.quiet', { type: 'button', onclick: () => { editing = true; configuration.hidden = false; clientId.focus(); } }, 'Change Microsoft app setup'),
        h('p.set-note', 'Work accounts may require your organization’s approval. Your notes stay on this phone if you cancel.')
      ], onClose: () => {
        cleanup();
        if (!finished) { finished = true; request('drive.cancelSignIn').catch(() => {}); reject(new DOMException('OneDrive sign-in cancelled.', 'AbortError')); }
      } });
      document.addEventListener('visibilitychange', resumed);
      window.addEventListener('focus', resumed);
      refresh();
    });
    try { return await accountPanel; } finally { accountPanel = null; }
  }

  async function chooseFolder(options) {
    const creating = !!(options && options.znoteCreate);
    if (!(await request('drive.status')).connected) await accountDialog();
    return new Promise((resolve, reject) => {
      let dialog, finished = false, busy = false, creatingFolder = false, current = null, listing = null, history = [];
      const location = h('p.set-note', 'OneDrive'), list = h('div.mobile-folders'), status = h('p.set-note', { role: 'status' });
      const name = h('input.input', { type: 'text', value: 'Z Note', maxlength: 100, 'aria-label': 'New OneDrive folder name', autocomplete: 'off' });
      const destination = () => location.textContent + ' / ' + name.value.trim() + (name.value.trim() === 'Z Note notebook' ? '' : ' / Z Note notebook');
      const canChoose = () => !!(creating ? listing : current);
      const up = h('button.btn.sm', { type: 'button', onclick: () => { if (!busy && history.length) { current = history.pop(); load(); } } }, 'Up one folder');
      const choose = h('button.btn.primary', { type: 'button', disabled: true, onclick: async () => {
        if (busy || !canChoose()) return;
        busy = true; choose.disabled = true;
        try {
          let selected;
          if (creating) {
            const folderName = name.value.trim();
            if (!folderName || /[\\/:*?"<>|\u0000-\u001f]/.test(folderName) || /[. ]$/.test(folderName) || /^\.{1,2}$/.test(folderName)) {
              throw new Error('Enter a folder name without slashes or special filename characters.');
            }
            if (!(await ZN.ui.confirm('Create “' + destination() + '” and save the notebooks, notes, photos and receipts currently on this phone there?', { title: 'Create notebook in OneDrive', ok: 'Create notebook' }))) return;
            if (finished) return;
            status.textContent = 'Creating your new OneDrive folder…';
            const requestedDestination = destination();
            creatingFolder = true;
            try { selected = await request('drive.createNotebook', { driveId: listing.driveId, itemId: listing.itemId, name: folderName }); }
            catch (error) { throw new Error(requestedDestination + ': ' + failText(error)); }
            finally { creatingFolder = false; }
          } else selected = await request('drive.select', { driveId: current.driveId, itemId: current.itemId });
          if (finished) return;
          const result = restoreHandle(selected);
          if (!result) throw new Error('This folder could not be selected.');
          finished = true; dialog.close(); resolve(result);
        } catch (error) { status.textContent = failText(error); }
        finally { busy = false; choose.disabled = !canChoose(); }
      } }, creating ? 'Create notebook here' : 'Use this folder');
      async function load() {
        busy = true; listing = null; choose.disabled = true; up.disabled = true; status.textContent = 'Loading folders…'; U.clear(list);
        try {
          const result = await request('drive.list', current ? { driveId: current.driveId, itemId: current.itemId } : {});
          if (finished) return;
          listing = result;
          location.textContent = ['OneDrive', ...history.concat(current || []).filter(Boolean).map(x => x.name)].join(' / ');
          for (const item of result.entries.filter(x => x.kind === 'directory')) list.append(h('button.btn.mobile-folder', { type: 'button', onclick: () => {
            if (busy) return;
            history.push(current); current = item; load();
          } }, ZN.icon('folder', 18), item.name));
          status.textContent = creating ? 'Choose where to create your new folder, then enter its name. Existing folders will be kept.' :
            list.childElementCount ? 'Open Z Note notebook or the folder containing it, then choose Use this folder.' : 'No subfolders here. Choose an existing Z Note notebook, or close this window and choose Create notebook in OneDrive.';
        } catch (error) { status.textContent = failText(error); }
        finally { busy = false; choose.disabled = !listing || !canChoose(); up.disabled = !history.length; }
      }
      dialog = ZN.ui.modal({ title: creating ? 'Create notebook in OneDrive' : 'Choose OneDrive notebook', width: 560,
        beforeClose: () => {
          if (!creatingFolder) return true;
          status.textContent = 'Waiting for OneDrive to confirm folder creation. This window can be closed when the request finishes or times out.';
          return false;
        },
        body: [location, up, list, creating ? h('label', 'New folder name', name) : null, status, choose], onClose: () => {
        if (!finished) { finished = true; reject(new DOMException('No notebook selected.', 'AbortError')); }
      } });
      load();
    });
  }
  window.showDirectoryPicker = chooseFolder;

  let notebookCreation = false;
  async function createNotebook(progress) {
    if (notebookCreation) throw new Error('Finish creating the current notebook first.');
    notebookCreation = true;
    try {
      const handle = await chooseFolder({ znoteCreate: true });
      if (progress) progress('Saving this phone’s notebook to OneDrive… Keep Z Note open until it finishes.');
      try { return await ZN.sync.createNotebook(handle); }
      catch (error) {
        const path = (handle.displayPath || 'OneDrive / ' + handle.name) + (handle.name === 'Z Note notebook' ? '' : ' / Z Note notebook');
        const reason = failText(error).replace(/\b(?:sync|try) again\b/gi, 'check your connection');
        throw new Error('The first upload to “' + path + '” did not finish. ' + reason + ' Your notes and previous notebook connection are unchanged on this phone. The new folder may contain a partial copy. Keep it for recovery. Resolve the problem above, then create again with a different new folder name to save a complete copy.');
      }
    } finally { notebookCreation = false; }
  }

  async function saveFile(blob, name) {
    const write = await request('export.begin', { name, mime: blob.type || 'application/octet-stream', size: blob.size });
    try {
      for (let offset = 0; offset < blob.size; offset += CHUNK) {
        await request('export.chunk', { writeId: write.writeId, offset, base64: bytes64(new Uint8Array(await blob.slice(offset, offset + CHUNK).arrayBuffer())) });
      }
      await request('export.finish', { writeId: write.writeId }, 600000);
    } catch (error) { await request('export.abort', { writeId: write.writeId }).catch(() => {}); throw error; }
  }

  function sourceInfo() {
    const sync = ZN.sync, handle = sync && sync.dir;
    return { connected: !!handle, folderName: handle ? handle.name : '', fullPath: !!handle, direct: !!(sync && sync.direct),
      parentPath: handle && handle.displayPath || '',
      notebookPath: handle ? (handle.displayPath || 'OneDrive / ' + handle.name) + (sync.direct ? '' : ' / Z Note notebook') : 'Stored on this phone' };
  }
  function sourcePanel() {
    const path = h('p.source-folder-value'), status = h('p.set-note', { role: 'status' });
    const help = h('p.set-note');
    const panel = h('div.set-group', h('b', 'Notebook location'), path, status, help);
    const paint = () => {
      const dir = ZN.sync.dir;
      path.textContent = sourceInfo().notebookPath;
      status.textContent = dir ? ZN.sync.statusText() : 'Create or open a cloud notebook to sync this phone.';
      help.textContent = !dir ? '' : dir.googleFolder ?
        'On your PC, open the same Google Drive folder in Z Note. Sync before switching devices. If both change the same page, the newer page wins.' : dir.googleDrive ?
        'Use the same Google account and notebook file on every device. Sync before switching devices. If both change the same page, the newer page wins.' :
        'On your PC, open the same folder inside OneDrive. Sync the PC and wait for OneDrive before syncing this phone. Work on one device at a time.';
    };
    paint(); const off = ZN.store.on('sync', () => { if (panel.isConnected) paint(); else off(); });
    return panel;
  }
  // The sidebar and Style & data use these same controls. Files exports are
  // snapshots. The native bridges support ongoing sync only for cloud handles.
  let actionPending = false;
  function syncPanel(onConnected) {
    const path = h('div.notebook-location'), summary = h('p.set-note');
    const status = h('p.set-note.notebook-status', { role: 'status', 'aria-live': 'polite' });
    const show = message => { status.textContent = message; };
    const connectedGoogle = () => ZN.sync.dir?.googleDrive || ZN.sync.dir?.googleFolder;
    const buttons = [];
    function action(label, fn, icon = '', style = '') {
      const button = h('button.btn' + (icon ? '.notebook-action' : '') + style, {
        type: 'button', onclick: async () => {
          if (actionPending) { show('Finish the current operation first.'); return; }
          actionPending = true;
          buttons.forEach(b => { b.disabled = true; });
          status.classList?.remove('error');
          show('');
          try { await fn(); }
          catch (error) {
            if (error.name !== 'AbortError') {
              status.classList?.add('error');
              show(failText(error));
              if (!status.isConnected) ZN.ui.toast(failText(error), { error: true });
            } else show('');
          } finally {
            actionPending = false;
            buttons.forEach(b => { b.disabled = false; });
            paint();
          }
        }
      }, icon ? ZN.icon(icon, 19) : null, h('span', label));
      buttons.push(button);
      return button;
    }
    const requireStorage = () => {
      if (ZN.store.memoryOnly) throw new Error('Local storage is unavailable. Download a backup before closing Z Note.');
    };
    const connect = async operation => {
      requireStorage();
      if (await operation()) {
        choose.hidden = true;
        open.setAttribute?.('aria-expanded', 'false');
        show('Connected to ' + sourceInfo().notebookPath + '.');
        if (onConnected) await onConnected();
      } else show('');
    };
    async function syncNow() {
      if (!ZN.sync.dir) throw new Error('Connect a notebook before syncing.');
      show('Syncing… Keep Z Note open.');
      if (!await ZN.sync.now()) throw new Error(ZN.sync.lastError || ZN.sync.statusText());
      show('Synced with ' + sourceInfo().notebookPath + '.');
    }
    const saveGoogle = () => {
      if (connectedGoogle()) return syncNow();
      return connect(() => google.choose(true, show));
    };
    const open = action('Open from existing folder', () => {
      choose.hidden = !choose.hidden;
      open.setAttribute?.('aria-expanded', String(!choose.hidden));
    }, 'folder', '.notebook-open');
    open.setAttribute?.('aria-expanded', 'false');
    const choose = h('div.notebook-open-options', { role: 'group', 'aria-label': 'Open a notebook' },
      google ? h('p.set-note', 'Saved on a PC or another phone? Open the same Z Note file with the same Google account.') : null,
      google ? action('Open from Google Drive', () => connect(() => google.choose(false, show))) : null,
      google && platform === 'ios' ? action('Open PC folder in Google Drive', () => connect(() => google.openFolder(show))) : null,
      action('Open OneDrive notebook', () => connect(async () => {
        if (ZN.sync.dir && !await ZN.ui.confirm('Switch to a OneDrive folder? Your previous cloud copy will stay in place. Combining notebooks also uploads your local pages and attachments.', { title: 'Switch sync location?', ok: 'Continue' })) return false;
        return ZN.sync.openExisting();
      })),
      h('p.set-note', 'For a local JSON file, choose Restore from backup.'));
    choose.hidden = true;
    const restore = () => {
      requireStorage();
      if (ZN.sync.dir) {
        manage.open = true;
        throw new Error('Choose Stop syncing on this device before restoring. This keeps the existing cloud copy separate.');
      }
      ZN.settings.pickBackupFile();
    };
    const saveCopy = async () => {
      const where = platform === 'ios' ? 'Choose a folder on this device in Files.' : 'Choose a folder in device storage.';
      if (!await ZN.ui.confirm(where + ' This saves a one-time JSON copy of your notebooks, photos, receipts and trash. Use Restore from backup to open it. Your current sync connection stays the same.',
        { title: 'Save to local folder', ok: 'Choose folder' })) return;
      show('Preparing a local copy…');
      await ZN.settings.download({ localCopy: true });
      show('Copy saved. Save again to include later edits.');
    };
    const stop = action('Stop syncing on this device', async () => {
      if (!ZN.sync.dir || !await ZN.ui.confirm('Future edits will stay on this device. Your local and cloud copies will remain available.', { title: 'Stop syncing?', ok: 'Stop syncing' })) return;
      await ZN.sync.unlink();
      show('Sync stopped. Your notes are still on this device.');
    });
    const disconnect = async isGoogle => {
      const provider = isGoogle ? 'Google Drive' : 'OneDrive';
      if (!await ZN.ui.confirm('Sign out of ' + provider + ' on this device? Any sync with this provider will stop. Your local and cloud copies will remain available.', { title: 'Disconnect ' + provider + '?', ok: 'Disconnect' })) return;
      if (ZN.sync.dir && !!connectedGoogle() === isGoogle) await ZN.sync.unlink();
      if (isGoogle) { await google.signOut(); signOutGoogle.hidden = true; }
      else { await request('drive.signOut'); signOutMicrosoft.hidden = true; }
      show('Signed out of ' + provider + '.');
    };
    const now = action('Sync now', syncNow);
    const copy = action('Copy location', async () => {
      await request('app.copyText', { text: sourceInfo().notebookPath });
      show('Location copied.');
    });
    const connectedActions = h('div.notebook-connected', now, copy);
    const newGoogle = google && action('Create in Google Drive', () => connect(() => google.choose(true, show)));
    const signOutGoogle = google && action('Disconnect Google Drive', () => disconnect(true));
    const signOutMicrosoft = action('Disconnect OneDrive', () => disconnect(false));
    function checkAccounts() {
      // The offline screen does not contact a provider just to display controls.
      if (!manage.open) return;
      if (google) google.status().then(s => { signOutGoogle.hidden = !(s.connected || s.folderConnected || connectedGoogle()); }).catch(() => {});
      request('drive.status').then(s => { signOutMicrosoft.hidden = !(s.connected || (ZN.sync.dir && !connectedGoogle())); }).catch(() => {});
    }
    const manage = h('details.notebook-manage', { ontoggle: checkAccounts }, h('summary', 'More sync options'),
      h('div.notebook-options', stop, newGoogle,
        action('Create notebook in OneDrive', () => connect(() => createNotebook(show))),
        signOutGoogle, signOutMicrosoft,
        h('p.set-note', 'Sync before switching devices. If both devices change the same page, the newer edit wins.')));
    if (signOutGoogle) signOutGoogle.hidden = !connectedGoogle();
    signOutMicrosoft.hidden = !ZN.sync.dir || !!connectedGoogle();
    const panel = h('div.notebook-panel', path, summary,
      h('div.notebook-actions',
        action('Download backup', async () => {
          show('Preparing your backup…');
          await ZN.settings.download();
          show('Backup saved.');
        }, 'download'),
        action('Restore from backup', restore, 'upload'),
        open, choose,
        action('Save to local folder', saveCopy, 'localSave'),
        google ? action('Save on Google Drive', saveGoogle, 'cloudSave', '.primary') : null),
      status, connectedActions,
      google ? h('p.set-note', 'Google sign-in is currently limited to approved accounts.') : null,
      manage);
    function paint() {
      const location = sourceInfo();
      path.textContent = location.notebookPath;
      const count = ZN.store.live?.().filter(page => page.type !== 'notebook').length;
      summary.textContent = (count == null ? '' : count + (count === 1 ? ' page · ' : ' pages · ')) +
        (location.connected ? ZN.sync.statusText() : ZN.store.memoryOnly ? 'Download a backup before closing' : 'Saved on this device');
      connectedActions.hidden = stop.hidden = !location.connected;
      now.disabled = copy.disabled = actionPending || !location.connected;
      if (newGoogle) newGoogle.hidden = !connectedGoogle();
      if (connectedGoogle() && signOutGoogle) signOutGoogle.hidden = false;
      if (location.connected && !connectedGoogle()) signOutMicrosoft.hidden = false;
    }
    paint();
    for (const event of ['sync', 'tree']) {
      const off = ZN.store.on(event, () => { if (panel.isConnected) paint(); else off(); });
    }
    return panel;
  }
  function sourceDialog() {
    const dialog = ZN.ui.modal({ title: 'Sync & backup', className: 'cloud-dialog', width: 550,
      body: [syncPanel(() => dialog.close())], buttons: [{ label: 'Done', primary: true }] });
    return dialog;
  }
  function installSourceUI() {
    let control;
    const paint = () => {
      if (control) control.querySelector('.source-folder-value').textContent = sourceInfo().notebookPath;
      ZN.store.emit('sourcefolder');
    };
    ZN.sourceFolder = {
      init: async () => { ZN.store.on('sync', paint); paint(); }, refresh: async () => paint(), info: sourceInfo,
      pathPanel: sourcePanel, open: sourceDialog,
      button: () => {
        if (!control) control = h('button.source-folder', { type: 'button', onclick: sourceDialog }, ZN.icon('folder', 16),
          h('span.source-folder-text', h('span.source-folder-label', 'Sync & backup'), h('span.source-folder-value', sourceInfo().notebookPath)));
        return control;
      }
    };
  }
  function installSetup() {
    ZN.setup = { init: async () => {
      if (ZN.sync.dir || await ZN.db.get('meta', platform + 'Setup')) return;
      const finish = () => ZN.db.put('meta', true, platform + 'Setup');
      const dialog = ZN.ui.modal({ title: 'Welcome to Z Note for ' + platformName, className: 'cloud-welcome cloud-dialog', width: 540, body: [
        h('p.modal-text', 'Keep your notes on this device or open a notebook from another device. You can change this later in Sync & backup.'),
        syncPanel(async () => { await finish(); dialog.close(); }),
        privacyButton()
      ], buttons: [
        { label: 'Use this phone for now', primary: true, onClick: () => { finish().catch(() => {}); } }
      ] });
    } };
  }
  function prepare() {
    document.documentElement.classList.add('mobile-app', platform + '-app');
    ZN.ai = null; // Windows-local Codex bridge is not part of these mobile previews.
    U.download = (blob, name) => {
      const work = saveFile(blob, name);
      work.catch(error => { if (error.name !== 'AbortError') ZN.ui.toast(failText(error), { error: true }); });
      return work;
    };
    installSourceUI(); installSetup(); ZN.awake = null;
    ZN.sync.pane = () => syncPanel();
    const playStore = platform === 'android' && ZN.android.distribution === 'google-play';
    const updatePane = () => h('div.settings',
      h('p.modal-text', 'Z Note for ' + platformName + ' ' + ZN.version),
      h('p.set-note', playStore ? 'Install updates through Google Play using the same Google account. Keep Z Note installed to preserve your notes. For a test version, use the Google account invited to the test.' : platform === 'ios' ? 'Install updates through TestFlight or App Store, depending on where you installed Z Note. Keep Z Note installed to preserve your notes.' : 'This is an Android preview. Install future APKs over this app to keep your notes. Do not uninstall it to update. Preview builds and public releases may use different signing keys; keep a backup before moving between them.'),
      platform === 'ios' ? null : h('button.btn', { type: 'button', onclick: () => request('app.openExternal', { url: playStore ? 'https://play.google.com/store/apps/details?id=io.github.zweeee.znote' : 'https://github.com/Zwe-e-e/z-note/releases' }) }, playStore ? 'Open Google Play' : 'Open Z Note releases'));
    ZN.updates.pane = updatePane; ZN.updates.open = () => ZN.settings.open('updates');
    const oldSnip = ZN.snip;
    if (oldSnip) {
      const pick = () => {
        const input = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', onchange: () => {
          const file = input.files && input.files[0]; if (file) oldSnip.fromBlob(file);
        } }); input.click();
      };
      oldSnip.menu = pick; oldSnip.start = pick;
    }
    document.addEventListener('click', event => {
      const link = event.target.closest && event.target.closest('a[href]');
      if (!link) return;
      const url = link.href;
      if (link.hasAttribute('download') && /^(data:|blob:)/.test(url)) {
        event.preventDefault(); fetch(url).then(r => r.blob()).then(blob => U.download(blob, link.download || 'Z Note image.png')).catch(() => {});
      } else if (/^https?:/.test(url) && !url.startsWith(location.origin + '/')) {
        event.preventDefault(); request('app.openExternal', { url }).catch(() => {});
      }
    }, true);
  }
  function privacyButton() {
    return h('button.btn', { type: 'button', onclick: openPrivacy }, 'Privacy & support');
  }
  function openPrivacy() {
    const page = (label, path) => h('button.btn', { type: 'button', onclick: () =>
      request('app.openExternal', { url: 'https://zwe-e-e.github.io/z-note/' + path })
        .catch(() => ZN.ui.toast('Could not open this link. Check your browser and connection.', { error: true })) }, label);
    return ZN.ui.modal({ title: 'Privacy & support', width: 520, body: [
      h('p.modal-text', 'Use Z Note offline without an account. Notes and attachments are stored on this device. Keep exported backups in a private location.'),
      h('p.set-note', 'If you enable sync, Z Note transfers all your notebooks, including attachments and trash, to the Google Drive or OneDrive account you choose.'),
      h('p.set-note', 'In Sync & backup, open More sync options to stop syncing. Copies already stored on your device or in the cloud remain there.'),
      h('div.set-actions', page('Privacy policy', 'privacy.html'), page('Support', 'support.html'))
    ], buttons: [{ label: 'Done', primary: true }] });
  }
  function back() {
    if (document.querySelector('.menu,.pop')) { ZN.ui.closeMenu(); return true; }
    const dialogs = document.querySelectorAll('.modal');
    if (dialogs.length) {
      const close = dialogs[dialogs.length - 1].querySelector('[aria-label="Close"]');
      if (close) { close.click(); return true; }
    }
    const donation = document.querySelector('dialog[open]');
    if (donation) { donation.close(); return true; }
    if (ZN.shell.closeMobileSidebar && ZN.shell.closeMobileSidebar()) return true;
    if (location.hash && location.hash !== '#/home') { ZN.go('home'); return true; }
    return false;
  }
  async function background() {
    try {
      const view = ZN.shell && ZN.shell.view();
      if (view && view.prepareExport) await view.prepareExport();
    } catch (_) { /* In-progress forms stay open when returning to the activity. */ }
    try { await ZN.store.checkpoint(); } catch (_) { /* Keep the current activity and its unsaved editor state. */ }
  }
  ZN.mobile = { platform, distribution: platform === 'android' && config.distribution === 'google-play' ? 'google-play' : 'preview', request, restoreHandle, prepare, background, back, saveFile, openPrivacy };
  // Preserve existing Android native callers and stored handles.
  if (platform === 'android') ZN.android = ZN.mobile;
  else ZN.ios = ZN.mobile;
})();

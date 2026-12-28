/* Shared mobile UI. Google Drive is the only cloud provider. Exports are local snapshots. */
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
        reject(new DOMException('The operation did not finish. Check your connection and try again.', 'TimeoutError'));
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
  // Only Google handles can initiate requests. Earlier folder links are retired in sync.init.
  function restoreHandle(value) {
    return google && (value?.googleDrive || value?.googleFolder) ? google.restore(value) : null;
  }
  const failText = error => error && error.message || 'The operation could not finish.';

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
      notebookPath: handle ? (handle.displayPath || 'Google Drive / ' + handle.name) + (sync.direct ? '' : ' / Z Note notebook') : 'Stored on this phone' };
  }
  function sourcePanel() {
    const path = h('p.source-folder-value'), status = h('p.set-note', { role: 'status' });
    const help = h('p.set-note');
    const panel = h('div.set-group', h('b', 'Notebook location'), path, status, help);
    const paint = () => {
      const dir = ZN.sync.dir;
      path.textContent = sourceInfo().notebookPath;
      status.textContent = dir ? ZN.sync.statusText() : 'Create or open a Google Drive notebook to sync this phone.';
      help.textContent = !dir ? '' : dir.googleFolder ?
        'On your PC, open the same Google Drive folder in Z Note. Sync before switching devices. If both change the same page, the newer page wins.' :
        'Use the same Google account and notebook file on every device. Sync before switching devices. If both change the same page, the newer page wins.';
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
    const disconnect = async () => {
      if (!await ZN.ui.confirm('Sign out of Google Drive on this device? Your local and cloud copies will remain available.', { title: 'Disconnect Google Drive?', ok: 'Disconnect' })) return;
      if (connectedGoogle()) await ZN.sync.unlink();
      await google.signOut();
      signOutGoogle.hidden = true;
      show('Signed out of Google Drive.');
    };
    const now = action('Sync now', syncNow);
    const copy = action('Copy location', async () => {
      await request('app.copyText', { text: sourceInfo().notebookPath });
      show('Location copied.');
    });
    const connectedActions = h('div.notebook-connected', now, copy);
    const newGoogle = google && action('Create in Google Drive', () => connect(() => google.choose(true, show)));
    const signOutGoogle = google && action('Disconnect Google Drive', disconnect);
    function checkAccount() {
      if (!google || !manage.open) return;
      google.status().then(s => { signOutGoogle.hidden = !(s.connected || s.folderConnected || connectedGoogle()); }).catch(() => {});
    }
    const manage = h('details.notebook-manage', { ontoggle: checkAccount }, h('summary', 'More sync options'),
      h('div.notebook-options', stop, newGoogle, signOutGoogle,
        h('p.set-note', 'Sync before switching devices. If both devices change the same page, the newer edit wins.')));
    if (signOutGoogle) signOutGoogle.hidden = !connectedGoogle();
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
      h('p.set-note', 'If you enable sync, Z Note transfers all your notebooks, including attachments and trash, to the Google Drive account you choose.'),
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
  // Preserve existing Android native callers.
  if (platform === 'android') ZN.android = ZN.mobile;
  else ZN.ios = ZN.mobile;
})();

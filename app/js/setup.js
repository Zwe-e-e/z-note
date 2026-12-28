/* Desktop first run uses the same notebook actions as the sidebar. */
(function () {
  'use strict';
  const ZN = window.ZN;
  let dialog = null, completed = false;

  function open(message = '') {
    if (dialog) return dialog;
    dialog = ZN.sourceFolder.open(message, async () => {
      dialog = null;
      completed = true;
      if (!ZN.store.memoryOnly) {
        try { await ZN.db.put('meta', { version: 1, mode: ZN.sync.dir ? 'folder' : 'browser' }, 'setup'); }
        catch (_) { ZN.ui.toast('Z Note could not remember your setup preference.', { error: true }); }
      }
    });
    return dialog;
  }

  async function init() {
    if (completed) return;
    let restored = false;
    try {
      restored = sessionStorage.getItem('zn.restoredOnce') === '1';
      if (restored) sessionStorage.removeItem('zn.restoredOnce');
    } catch (_) { /* Optional feedback when session storage is unavailable. */ }
    if (restored) {
      open('Backup restored on this PC. You can save to a local folder or Google Drive.');
      return;
    }
    if (ZN.sync.dir || dialog) return;
    if (!ZN.store.memoryOnly) {
      try {
        const saved = await ZN.db.get('meta', 'setup');
        if (saved?.version >= 1) { completed = true; return; }
      } catch (_) { /* Show the local options if the preference was unavailable. */ }
    }
    if (!completed && !ZN.sync.dir) open(ZN.store.memoryOnly ? 'Temporary session. Download a backup before closing.'
      : 'Close this window to keep your notes on this PC.');
  }
  ZN.setup = { init, open };
})();

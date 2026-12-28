/* Z Note · "Style & data": make it yours, back it up, learn the shortcuts */
(function () {
  'use strict';
  const ZN = window.ZN, U = ZN.util, h = U.h, S = ZN.store, ui = ZN.ui, db = ZN.db;

  const KEYS = ['paper', 'pattern', 'ink', 'head', 'body', 'size', 'width'];
  const OPTIONS = {
    paper: [['cream', 'Cream', '#FCF8EC'], ['white', 'White', '#FFFFFF'], ['kraft', 'Kraft', '#EAD7B2'], ['night', 'Night', '#211F1C']],
    pattern: [['dots', 'Dots'], ['lines', 'Lines'], ['grid', 'Grid'], ['blank', 'Blank']],
    ink: [['blue', 'Blue', '#2E4A8C'], ['black', 'Black', '#2A2823'], ['red', 'Red', '#AE3B26'], ['green', 'Green', '#2B6B49'], ['violet', 'Violet', '#5B418F'], ['teal', 'Teal', '#1F6A71']],
    head: [['hand', 'Handwritten', 'var(--font-hand)'], ['marker', 'Marker', 'var(--font-marker)'], ['serif', 'Serif', '"Sitka Heading", Georgia, serif'], ['sans', 'Clean', 'var(--font-sans)']],
    body: [['serif', 'Serif', 'var(--font-serif)'], ['sans', 'Clean', 'var(--font-sans)'], ['mono', 'Typewriter', 'var(--font-mono)'], ['hand', 'Handwritten', 'var(--font-hand)']],
    size: [['s', 'Small'], ['m', 'Medium'], ['l', 'Large']],
    width: [['narrow', 'Narrow'], ['normal', 'Normal'], ['wide', 'Wide'], ['full', 'Full']]
  };

  function applyStyle() {
    const st = S.settings.style, root = document.documentElement;
    KEYS.forEach(k => { if (st[k]) root.setAttribute('data-' + k, st[k]); });
    try { localStorage.setItem('zn.style', JSON.stringify(st)); } catch (e) {}
  }
  function setStyle(k, v) {
    S.settings.style[k] = v;
    S.saveSettings();
    applyStyle();
    S.emit('style', k);
  }

  /* ---------- style ---------- */
  function seg(key) {
    const row = h('div.seg', { role: 'radiogroup' });
    OPTIONS[key].forEach(o => {
      const isFont = key === 'head' || key === 'body';
      const b = h('button' + (S.settings.style[key] === o[0] ? '.on' : ''), { type: 'button', role: 'radio', style: isFont ? { fontFamily: o[2] } : null },
        (key === 'paper' || key === 'ink') ? h('span.dot', { style: { '--sw': o[2] } }) : null, o[1]);
      b.addEventListener('click', () => {
        setStyle(key, o[0]);
        row.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
      });
      row.append(b);
    });
    return row;
  }
  const setRow = (label, control) => h('div.set-row', h('span.set-label', label), control);

  // Only locally resized PNGs can be rendered, including after restoring a backup.
  function logoURL(value) {
    return typeof value === 'string' && value.length <= 100000 && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : '';
  }

  async function readLogo(file) {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type) && !(!file.type && /\.(png|jpe?g|webp)$/i.test(file.name))) {
      throw new Error('Choose a PNG, JPG or WebP image.');
    }
    if (file.size > 5 * 1024 * 1024) throw new Error('Choose an image smaller than 5 MB.');
    const url = URL.createObjectURL(file), image = new Image();
    try {
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = () => reject(new Error('That image could not be opened. Please choose another image.'));
        image.src = url;
      });
      if (!image.naturalWidth || !image.naturalHeight) throw new Error('That image has no visible size.');
      const scale = Math.min(1, 128 / Math.max(image.naturalWidth, image.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      const result = logoURL(canvas.toDataURL('image/png'));
      if (!result) throw new Error('That image could not be saved. Please choose a smaller image.');
      return result;
    } finally { URL.revokeObjectURL(url); }
  }

  function logoPicker() {
    const preview = h('div.brand-mark.sidebar-logo-preview', { 'aria-label': 'Sidebar logo preview' });
    const status = h('p.set-note', { role: 'status' });
    const input = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', hidden: true, 'aria-label': 'Choose sidebar logo image' });
    const choose = h('button.btn.sm', { type: 'button', onclick: () => input.click() }, 'Choose logo…');
    const reset = h('button.btn.quiet.sm', { type: 'button', onclick: () => {
      S.setSetting('sidebarLogo', ''); render(); status.textContent = 'Original Z logo restored.';
    } }, 'Reset to Z');
    const control = h('div.sidebar-logo-control',
      h('div.sidebar-logo-actions', preview, choose, reset), input,
      h('p.set-note', 'PNG, JPG or WebP, up to 5 MB. Saved on this device and included in your backup.'), status);
    function render() {
      const src = logoURL(S.settings.sidebarLogo);
      U.clear(preview).append(src ? h('img', { src, alt: 'Custom sidebar logo', onerror: () => {
        preview.textContent = 'Z'; preview.classList.remove('custom-logo');
      } }) : document.createTextNode('Z'));
      preview.classList.toggle('custom-logo', !!src);
      reset.disabled = !src;
    }
    input.addEventListener('change', () => {
      const file = input.files && input.files[0]; input.value = '';
      if (!file) return;
      choose.disabled = reset.disabled = true;
      status.textContent = 'Preparing your logo…';
      S.trackDataWork(async () => {
        try {
          const src = await readLogo(file);
          // Closing this pane cancels an unfinished selection.
          if (!control.isConnected) return;
          S.setSetting('sidebarLogo', src);
          status.textContent = 'Logo updated.';
        } catch (e) { status.textContent = e.message || 'That image could not be saved. Please try another image.'; }
        finally { choose.disabled = false; render(); }
      });
    });
    render();
    return control;
  }

  function stylePane() {
    const name = h('input.input', { type: 'text', value: S.settings.name || '', placeholder: 'Your name, for the greeting on Home', maxlength: 40 });
    name.addEventListener('input', () => S.setSetting('name', name.value.trim()));
    const wheel = h('div.seg');
    [['zoom', 'Zooms in and out'], ['pan', 'Scrolls the board']].forEach(o => {
      const b = h('button' + ((S.settings.wheel || 'zoom') === o[0] ? '.on' : ''), { type: 'button' }, o[1]);
      b.addEventListener('click', () => { S.setSetting('wheel', o[0]); wheel.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b)); });
      wheel.append(b);
    });
    return h('div.settings',
      setRow('Call me', name),
      setRow('Sidebar logo', logoPicker()),
      setRow('Paper', seg('paper')),
      setRow('Page pattern', seg('pattern')),
      setRow('Ink colour', seg('ink')),
      setRow('Headings', seg('head')),
      setRow('Writing', seg('body')),
      setRow('Text size', seg('size')),
      setRow('Page width', seg('width')),
      setRow('Mouse wheel', wheel));
  }

  /* ---------- backup: one file ---------- */
  function timestamp(value) {
    if (typeof value !== 'number' && typeof value !== 'string') return 0;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  // Metadata-only edits advance mod without changing updated. Missing legacy
  // revisions must not become "now" and outrank newer notes on this PC.
  const pageRevision = p => timestamp(p.mod) || timestamp(p.updated) || timestamp(p.created);
  const imageRevision = im => timestamp(im.mod) || timestamp(im.created);
  function pictureIds(page) {
    const c = page.content || {};
    const items = page.type === 'note' ? c.blocks || [] : page.type === 'board' ? c.items || [] : [];
    return items.filter(item => item && (item.t === 'image' || item.t === 'img' || item.kind === 'image'))
      .map(item => String(item.src || ''));
  }
  async function validatePhoto(record) {
    const blob = record && record.blob;
    if (!blob || !Number.isSafeInteger(blob.size) || blob.size <= 0 || !/^image\//.test(blob.type || '') ||
        (record.mime && record.mime !== blob.type)) {
      throw new Error('A photo in this backup is missing or has an invalid file type. Nothing has been restored.');
    }
    const size = await U.imageSize(blob);
    if (!(size.w > 0) || !(size.h > 0)) throw new Error('A photo in this backup could not be read. Nothing has been restored.');
  }
  async function exportAll() {
    const view = ZN.shell && ZN.shell.view();
    if (view && view.prepareExport) await view.prepareExport();
    if (S.flushDataWork) await S.flushDataWork();
    await S.flush();
    const settings = JSON.parse(JSON.stringify(S.settings));
    const pages = JSON.parse(JSON.stringify(Array.from(S.pages.values())));
    // A failed image read must not turn into an apparently complete backup.
    const blobs = S.memoryOnly ? await S.listBlobs() : await db.all('blobs');
    const byId = new Map(blobs.map(b => [b.id, b]));
    for (const page of pages) if (page.type === 'budget') {
      if (!ZN.budget || !ZN.budget.attachmentIds) throw new Error('Budget receipts could not be loaded. Reopen the current Z Note version and try again.');
      for (const id of ZN.budget.attachmentIds(page)) {
        const rec = byId.get(id);
        if (!rec || rec.kind !== 'attachment') throw new Error('A budget receipt is missing. Sync its source folder or remove the missing attachment before backing up.');
        const info = await S.attachmentInfo(rec.blob);
        if (rec.mime !== info.mime) throw new Error('A budget receipt has an invalid file type. The backup was not created.');
      }
    }
    const images = [];
    for (const b of blobs) {
      images.push({ id: b.id, mime: b.mime, name: b.name, kind: b.kind, w: b.w, h: b.h, created: b.created, mod: imageRevision(b), data: await U.blobToDataURL(b.blob) });
    }
    return { app: 'znote', version: 1, exported: Date.now(), settings, pages, images };
  }

  async function download() {
    const data = await exportAll();
    const name = 'Z Note backup ' + U.ymd() + '.json';
    await U.download(new Blob([JSON.stringify(data)], { type: 'application/json' }), name);
    S.setSetting('backupAt', Date.now());
    ui.toast((ZN.mobile || ZN.android) ? 'Backup saved: “' + name + '”.' : 'Backup download started: “' + name + '”. Check that the file has finished saving before closing Z Note.', { ms: 8000 });
    return name;
  }

  function normalizePage(p) {
    if (!p || typeof p !== 'object' || !p.id || ['notebook', 'note', 'todo', 'board', 'budget'].indexOf(p.type) < 0) return null;
    if (p.type === 'budget' && (!ZN.budget || !ZN.budget.normalizeContent)) throw new Error('Budget pages could not be loaded. Reopen the current Z Note version and try again.');
    const out = {
      id: String(p.id), type: p.type, title: String(p.title || ''), icon: String(p.icon || ''), color: String(p.color || ''),
      parentId: p.parentId ? String(p.parentId) : null, order: +p.order || 0,
      created: timestamp(p.created) || timestamp(p.updated) || timestamp(p.mod),
      updated: timestamp(p.updated) || timestamp(p.created), mod: pageRevision(p),
      tags: Array.isArray(p.tags) ? p.tags.map(String) : [], fav: !!p.fav, trashed: +p.trashed || 0,
      content: p.content && typeof p.content === 'object' ? p.content : S.blank(p.type)
    };
    const c = out.content;
    if (p.type === 'note') {
      c.blocks = (Array.isArray(c.blocks) ? c.blocks : []).filter(b => b && b.id && b.t)
        .map(b => Object.assign({}, b, { html: U.cleanHTML(String(b.html || '')), cap: b.cap ? U.text(String(b.cap)) : '' }));
    } else if (p.type === 'todo') {
      c.tasks = (Array.isArray(c.tasks) ? c.tasks : []).filter(t => t && t.id).map(t => Object.assign({}, t, { text: String(t.text || '') }));
    } else if (p.type === 'board') {
      c.items = (Array.isArray(c.items) ? c.items : []).filter(i => i && i.id && i.kind)
        .map(i => (typeof i.text === 'string' ? Object.assign({}, i, { text: U.cleanHTML(i.text) }) : i));
    } else if (p.type === 'budget') {
      out.content = ZN.budget.normalizeContent(c);
    }
    return out;
  }

  /* mode: 'merge' keeps what you have and adds/updates from the backup; 'replace' wipes first */
  async function importData(data, mode, { disconnectSync = false } = {}) {
    if (!data || data.app !== 'znote' || !Array.isArray(data.pages)) throw new Error('That file is not a Z Note backup.');
    const pages = data.pages.map(normalizePage);
    if (pages.some(page => !page)) throw new Error('This backup contains an invalid or unsupported page. Update Z Note before restoring it. Nothing has been restored.');
    const images = Array.isArray(data.images) ? data.images : [];
    if (S.checkpoint && !S.memoryOnly) await S.checkpoint();
    else { if (S.flushDataWork) await S.flushDataWork(); await S.flush(); }
    if (S.hasUnsaved && S.hasUnsaved()) throw new Error('Your current notes could not be saved. Keep this window open and try restoring again later.');
    const puts = pages.filter(p => {
      if (mode === 'replace') return true;
      const e = S.pages.get(p.id);
      return !e || pageRevision(p) > pageRevision(e);
    });
    const have = new Map((mode === 'replace' ? [] : (S.memoryOnly ? await S.listBlobs() : await db.all('blobs'))).map(b => [b.id, b]));
    const records = [];
    const validatedPhotos = new Set();
    const incomingIds = new Set();
    for (const im of images) {
      if (!im || !im.id) continue;
      if (incomingIds.has(String(im.id))) throw new Error('This backup contains duplicate photo or receipt IDs. Nothing has been restored.');
      incomingIds.add(String(im.id));
      const existing = have.get(String(im.id));
      if (existing && imageRevision(im) <= imageRevision(existing)) continue;
      let blob = null;
      try { blob = im.blob || (im.data ? U.dataURLToBlob(im.data) : null); } catch (e) { blob = null; }
      if (!blob) throw new Error('A photo or receipt in this backup could not be read. Nothing has been restored.');
      const attachment = im.kind === 'attachment' || im.mime === 'application/pdf' || (blob && blob.type === 'application/pdf');
      let mime = im.mime || (blob && blob.type);
      if (attachment) {
        const info = await S.attachmentInfo(blob);
        if (mime && mime !== info.mime) throw new Error('A receipt in this backup has an invalid file type. Nothing has been restored.');
        mime = info.mime;
        if (blob.type !== mime) blob = new Blob([blob], { type: mime });
      }
      const record = {
        id: String(im.id), blob, mime, size: blob.size, w: +im.w || 0, h: +im.h || 0,
        name: String(im.name || ''), kind: attachment ? 'attachment' : im.kind === 'snip' ? 'snip' : 'image',
        created: timestamp(im.created), mod: imageRevision(im)
      };
      if (!attachment) {
        await validatePhoto(record);
        validatedPhotos.add(record.id);
      }
      records.push(record);
      have.set(String(im.id), record);
    }
    // Validate before the transaction, including trash and legacy image blocks.
    // Snips deliberately leaves empty frames when a photo is deleted; only an
    // explicit deletion marker can distinguish these from an incomplete backup.
    const incomingTomb = data.settings && data.settings.tomb || {};
    const localTomb = mode === 'replace' ? {} : S.settings.tomb || {};
    const usedTomb = {};
    // A newer same-ID blob also changes retained pages. Validate its use there
    // so a receipt cannot replace a photo (or a photo replace a receipt).
    const changedImages = new Set(records.map(rec => rec.id));
    const checkedPages = new Map(puts.map(page => [page.id, page]));
    if (mode !== 'replace') for (const page of S.pages.values()) {
      const refs = page.type === 'budget' ? ZN.budget.attachmentIds(page) : pictureIds(page);
      if (!checkedPages.has(page.id) && refs.some(id => changedImages.has(id))) checkedPages.set(page.id, page);
    }
    for (const page of checkedPages.values()) for (const id of pictureIds(page)) {
      const record = have.get(id);
      if (!record) {
        const deleted = Math.max(timestamp(incomingTomb['i:' + id]), timestamp(localTomb['i:' + id]));
        if (!id || !deleted) throw new Error('A note or board photo is missing from this backup, with no record of it being deleted. Sync the original notebook and create a complete backup. Nothing has been restored.');
        usedTomb['i:' + id] = deleted;
      } else if (!validatedPhotos.has(id)) {
        await validatePhoto(record);
        validatedPhotos.add(id);
      }
    }
    for (const page of checkedPages.values()) if (page.type === 'budget') {
      for (const id of ZN.budget.attachmentIds(page)) {
        if (!have.has(id) || have.get(id).kind !== 'attachment') throw new Error('A budget receipt is missing from this backup. Nothing has been restored.');
        const record = have.get(id), info = await S.attachmentInfo(record.blob);
        if (record.mime !== info.mime) throw new Error('A budget receipt has an invalid file type. Nothing has been restored.');
      }
    }
    let st = null;
    if (mode === 'replace' && data.settings && typeof data.settings === 'object') {
      const d = S.defaults();
      st = Object.assign(d, data.settings, { style: Object.assign(d.style, data.settings.style || {}), seeded: true });
      st.sidebarLogo = logoURL(st.sidebarLogo);
    } else if (mode !== 'replace' && Object.keys(usedTomb).some(key => usedTomb[key] > timestamp(localTomb[key]))) {
      // Keep only the deletion evidence actually used by imported placeholders;
      // unrelated backup deletions must not remove current notes or photos.
      st = Object.assign({}, S.settings, { tomb: Object.assign({}, localTomb, usedTomb) });
    }
    // A synced reset leaves a deletion for each old record. Restore is an
    // explicit revival, but only for records selected by the merge above.
    // Advance each losing revision just past its deletion, never to "now".
    // Preserve creation/edit dates, newer local edits and empty photo frames.
    const prior = S.settings.tomb || {};
    const revive = (key, record) => {
      const removed = Math.max(timestamp(prior[key]), timestamp(st?.tomb?.[key]));
      if (removed && removed >= record.mod) {
        if (!Number.isSafeInteger(removed + 1)) throw new Error('Invalid deletion date. Nothing has been restored.');
        record.mod = removed + 1;
      }
    };
    for (const p of puts) revive('p:' + p.id, p);
    for (const im of records) revive('i:' + im.id, im);
    await db.syncBatch({ pages: puts, images: records, replace: mode === 'replace', settings: st, disconnectSync });
    if (st) try { localStorage.setItem('zn.style', JSON.stringify(st.style)); } catch (e) {}
    return { pages: puts.length, images: records.length };
  }

  async function askImport(data, fileName) {
    if (!data || data.app !== 'znote' || !Array.isArray(data.pages)) { ui.toast('That file is not a Z Note backup.', { error: true }); return; }
    const n = data.pages.filter(p => p && p.type !== 'notebook').length;
    const im = (data.images || data.imageFiles || []).length;
    const when = data.exported ? new Date(data.exported).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'an unknown date';
    const source = ZN.sync?.dir;
    const desktop = !(ZN.mobile || ZN.android);
    const localOnly = !desktop && source ? h('input', { type: 'checkbox', checked: true }) : null;
    // A merge can import older pages without changing seedAt. Require the
    // original starter set, its two inbox IDs, and no pictures, even in Snips.
    // A synced reset may still have deletion markers for the old notebook.
    async function onlyStarterPages() {
      if (!S.ready || S.memoryOnly) return false;
      const { seeded, seedAt, ideasId, inboxId } = S.settings;
      if (S.pages.size) {
        const expected = new Set(['Ideas', 'Work', 'Study & reference', 'Personal', 'Start here',
          'Idea inbox', 'Brainstorm (example)', 'This week', 'Reference clippings', 'To-do inbox']);
        if (!seeded || !timestamp(seedAt) || S.pages.size !== expected.size ||
            S.pages.get(ideasId)?.title !== 'Idea inbox' || S.pages.get(inboxId)?.title !== 'To-do inbox') return false;
        for (const p of S.pages.values()) {
          if (!expected.delete(p.title) || p.trashed || !timestamp(p.created) || p.updated !== p.created ||
              p.mod < p.created || !timestamp(p.mod) || p.mod > seedAt || seedAt - p.created > 60000) return false;
        }
      }
      // listBlobs() returns [] on a read failure. Never treat that as proof
      // that it is safe to replace data, or ignore another window's pages.
      try {
        const [saved, blobs] = await Promise.all([db.all('pages'), db.all('blobs')]);
        return !blobs.length && saved.every(p => S.pages.has(p.id) && S.pages.get(p.id).mod === p.mod);
      } catch (e) { return false; }
    }
    const simple = desktop && await onlyStarterPages();
    let m = null;
    const go = async mode => {
      m.close();
      const frozen = Array.from(document.querySelectorAll('#app, .modal')).map(el => ({ el, inert: el.inert }));
      frozen.forEach(item => { item.el.inert = true; });
      const blockEditing = e => { if (e.type !== 'keydown' && e.type !== 'hashchange') e.preventDefault(); e.stopImmediatePropagation(); };
      const editEvents = ['keydown', 'cut', 'paste', 'drop', 'hashchange'];
      editEvents.forEach(type => window.addEventListener(type, blockEditing, true));
      const status = h('p.modal-text', 'Reading the backup and saving its pages and attachments…');
      const reloadButton = h('button.btn.primary', { type: 'button', hidden: true, onclick: () => location.reload() }, 'Reload Z Note');
      const progress = ui.modal({ title: 'Restoring your notebook', dismissable: false, width: 500, body: [status, reloadButton] });
      let paused = false, restored = false;
      try {
        if (S.otherWindowsOpen && await S.otherWindowsOpen()) throw new Error('Close other Z Note windows before restoring this backup.');
        if (ZN.sync && ZN.sync.pause) { await ZN.sync.pause(); paused = true; }
        const view = ZN.shell && ZN.shell.view();
        if (view && view.prepareExport) await view.prepareExport();
        if (ZN.sync?.dir !== source) throw new Error('The sync location changed. Please open the backup again.');
        if (simple) {
          await S.flushDataWork();
          if (!await onlyStarterPages()) throw new Error('Your local notes changed. Open the backup again to choose how to restore it.');
        }
        const r = await importData(data, mode, { disconnectSync: desktop || !!localOnly?.checked });
        restored = true;
        if (desktop) try { sessionStorage.setItem('zn.restoredOnce', '1'); } catch (e) {}
        status.textContent = 'Restored ' + r.pages + ' pages and ' + r.images + ' pictures or attachments. Reload Z Note to open them.';
        reloadButton.hidden = false;
        // Keep the old in-memory notebook inert and sync paused until it has
        // been replaced by the freshly restored database on reload.
        location.reload();
      } catch (e) {
        if (restored) status.textContent = 'The backup is restored. Reload Z Note, or close and reopen this window, to open it.';
        else { progress.close(); ui.toast('Restore failed: ' + (e.message || e), { error: true, ms: 8000 }); }
      } finally {
        if (!restored) {
          editEvents.forEach(type => window.removeEventListener(type, blockEditing, true));
          frozen.forEach(item => { item.el.inert = item.inert; });
          if (paused && ZN.sync.resume) ZN.sync.resume();
        }
      }
    };
    m = ui.modal({
      title: 'Restore this backup?', width: 500,
      body: [
        desktop && fileName ? h('p.modal-text', { style: { overflowWrap: 'anywhere' } }, h('b', fileName)) : null,
        h('p.modal-text', 'This backup holds ' + n + (n === 1 ? ' page' : ' pages') + ' and ' +
          im + (im === 1 ? ' picture or attachment' : ' pictures or attachments') + ', saved on ' + when + '.'),
        simple ? (S.pages.size ? h('p.modal-text', 'Your backup will replace the starter pages on this PC.') : null) :
          h('p.modal-text', h('b', 'Add to my notebook'), ' combines both copies and keeps the newer version of each page. ',
            h('b', 'Replace my notebook'), ' replaces the current pages and attachments with this backup.'),
        desktop ? h('p.set-note', source ? 'Restoring disconnects sync on this PC. Your synced copy stays unchanged.' :
          'Sync stays off until you choose a location for this notebook.') : null,
        localOnly ? h('label.modal-text', localOnly, ' Restore on this device only and disconnect sync') : null,
        localOnly ? h('p.set-note', 'Leave this checked to keep the synced copy unchanged. You can reconnect later. If you uncheck it, automatic sync can upload restored pages and apply changes or deletions from other devices.') : null
      ],
      buttons: simple ? [
        { label: 'Cancel', quiet: true },
        { label: 'Restore', primary: true, onClick: () => { go('replace'); return false; } }
      ] : [
        { label: 'Cancel', quiet: true },
        { label: 'Replace my notebook', danger: true, onClick: () => { go('replace'); return false; } },
        { label: 'Add to my notebook', primary: true, onClick: () => { go('merge'); return false; } }
      ]
    });
  }

  function pickBackupFile() {
    const inp = h('input', { type: 'file', accept: '.json,application/json' });
    inp.addEventListener('change', async () => {
      const f = inp.files && inp.files[0];
      if (!f) return;
      try { await askImport(JSON.parse(await f.text()), f.name); }
      catch (e) { ui.toast('That file could not be read as a Z Note backup.', { error: true }); }
    });
    inp.click();
  }

  /* ---------- data pane ---------- */
  function dataPane() {
    if (!ZN.mobile && !ZN.android) return ZN.sourceFolder.actions();
    const stats = h('p.set-note', 'Counting…');
    let countVersion = 0;
    async function count() {
      const version = ++countVersion;
      const blobs = await S.listBlobs();
      let used = '';
      try { const est = await navigator.storage.estimate(); if (est && est.usage) used = ' · about ' + U.bytes(est.usage) + ' on disk'; } catch (e) {}
      if (version === countVersion) stats.textContent = S.live().filter(p => p.type !== 'notebook').length + ' pages · ' + blobs.length + ' pictures or attachments' + used;
    }
    const recount = () => count().catch(() => { stats.textContent = 'Could not count saved files. Try opening Sync & backup again.'; });
    recount();
    for (const event of ['tree', 'blobs']) {
      const off = S.on(event, () => { if (stats.isConnected) recount(); else off(); });
    }
    return h('div.settings',
      h('p.set-note', h('b', 'Where your notes live: '), (ZN.mobile || ZN.android) ? 'on this phone. Use Cloud sync to connect a notebook and save a separate backup from time to time.' : 'inside this browser’s storage on this PC. Sync with one Google Drive file, an existing Drive notebook folder or a local folder such as OneDrive. Keep a separate backup.'),
      stats,
      ZN.sync ? ZN.sync.pane() : null,
      h('div.set-group', h('h3', 'Backup file'),
        h('p.set-note', 'One file with every page, picture and receipt attachment. Keep it somewhere safe, or use it to move your notebook by hand.'),
        h('div.set-actions',
          h('button.btn', { type: 'button', onclick: () => download().catch(e => ui.toast('Backup failed: ' + (e.message || e), { error: true })) }, ZN.icon('download', 15), 'Download a backup'),
          h('button.btn', { type: 'button', onclick: pickBackupFile }, ZN.icon('upload', 15), 'Restore from a file…'))),
      h('div.set-group', h('h3', 'Start over'),
        h('p.set-note', 'To restore a backup, use Restore from a file above. Starting fresh erases your pages, photos and receipts. If sync is connected, it also erases them from the sync location and other devices when they sync.'),
        h('div.set-actions',
          h('button.btn.danger', { type: 'button', onclick: () => startFresh() }, ZN.icon('trash', 15), 'Start a fresh notebook…'))));
  }

  /* ---------- start over: wipe this PC's notebook and put the starter notebooks back ---------- */
  async function startFresh() {
    const pages = S.live().filter(p => p.type !== 'notebook').length + S.trashed().filter(p => p.type !== 'notebook').length;
    const pics = (await S.listBlobs()).length;
    const synced = ZN.sync && ZN.sync.dir ? ZN.sync.dir.displayPath || ZN.sync.dir.name : '';
    let m = null;
    const reseed = () => { S.settings.expanded = {}; ZN.templates.seed(); };      // the same starter notebooks as the very first run
    const erase = async () => {
      m.close();
      try {
        if (synced) await ZN.sync.resetAll(reseed);          // empties the sync folder too, so every PC starts over
        else { await S.flush(); await S.wipeLocal(); reseed(); }
        if (panel) panel.close();
        ZN.go('home');
        ui.toast(synced ? 'Fresh notebook ready here and in “' + synced + '”. Your other PCs follow the next time they sync.'
          : 'Fresh notebook ready, with the starter notebooks back in place.', { ms: 7000 });
      } catch (e) {
        ui.toast('Could not start fresh: ' + ((e && e.message) || e), { error: true, ms: 8000 });
      }
    };
    m = ui.modal({
      title: 'Start a fresh notebook?', width: 520,
      body: [
        h('p.modal-text', 'This erases everything in Z Note on this PC — ' + pages + (pages === 1 ? ' page' : ' pages') + ' and ' +
          pics + (pics === 1 ? ' picture or attachment' : ' pictures or attachments') + ', including what is in the trash. It cannot be undone.'),
        h('p.modal-text', 'You then begin again with the starter notebooks — Ideas, Work, Study & reference and Personal — and the example brainstorm board, just like the first time you opened Z Note.'),
        synced ? h('p.modal-text', 'The synced notebook in ', h('b', synced), ' is replaced too, so ',
          h('b', 'your other devices lose the old pages too'), ' the next time they sync. To reset only this PC, press Cancel and choose “Stop syncing on this PC” first.') : null
      ],
      buttons: [
        { label: 'Cancel', quiet: true },
        { label: 'Download a backup first', onClick: () => { download().catch(e => ui.toast('Backup failed: ' + (e.message || e), { error: true })); return false; } },
        { label: synced ? 'Erase here and on synced devices' : 'Erase and start fresh', danger: true, onClick: () => { erase(); return false; } }
      ]
    });
  }

  /* ---------- shortcuts pane ---------- */
  function keysPane() {
    const k = (label, keys) => [h('span', label), h('div', keys.split(' ').map(x => h('kbd', x)))];
    const group = (title, rows) => h('div.set-group', h('h3', title), h('div.keys', rows));
    return h('div.settings', { style: { gap: '0' } },
      h('div.keys', { style: { marginBottom: '16px' } },
        k('Search everything', 'Ctrl K'), k('Snip the screen', 'Alt S'), k('New note', 'Alt N'), k('New to-do list', 'Alt T'),
        k('New board', 'Alt B'), k('Home', 'Alt H'), k('Show or hide the sidebar', 'Ctrl \\')),
      group('In a note', [
        k('Block menu', '/'), k('Heading', '#'), k('Bullet', '-'), k('To-do', '[]'), k('Numbered list', '1.'), k('Quote', '>'),
        k('Bold · italic · underline', 'Ctrl B/I/U'), k('Highlight', 'Ctrl Shift H'), k('Link (with text selected)', 'Ctrl K'),
        k('Indent · outdent', 'Tab Shift+Tab'), k('Move a line up or down', 'Alt ↑/↓'), k('Undo · redo', 'Ctrl Z/Y')]),
      group('Budget pages and tasks', [
        k('Undo a saved change', 'Ctrl Z'), k('Redo', 'Ctrl Y'), k('Redo (alternative)', 'Ctrl Shift Z')]),
      group('On a board', [
        k('Select · hand', 'V H'), k('Sticky · text', 'N T'), k('Box · circle · diamond', 'R O D'), k('Arrow · pen', 'L P'),
        k('Frame · eraser', 'F E'), k('Move around', 'Space drag'), k('Zoom', 'Ctrl +/-'), k('Fit everything', 'Shift 1'),
        k('Duplicate', 'Ctrl D'), k('Bring forward · send back', '] [')]));
  }

  /* ---------- the panel ---------- */
  let panel = null;
  function open(tab, checkUpdates) {
    const body = h('div');
    const panes = { style: ['Style', stylePane], data: ['Sync & backup', dataPane], keys: ['Shortcuts', keysPane],
      updates: ['Updates', () => ZN.updates.pane(!!checkUpdates)] };
    if (ZN.ai) panes.ai = ['AI connection', ZN.ai.pane];
    const tabs = h('div.tabs', { role: 'tablist' });
    const show = id => {
      tabs.querySelectorAll('.tab').forEach(t => t.classList.toggle('on', t.dataset.id === id));
      U.clear(body).append(panes[id][1]());
      checkUpdates = false;
    };
    Object.keys(panes).forEach(id => tabs.append(h('button.tab', { type: 'button', role: 'tab', dataset: { id }, onclick: () => show(id) }, panes[id][0])));
    panel = ui.modal({ title: 'Style & data' + (ZN.version ? ' · v' + ZN.version : ''), width: 640, body: [tabs, body], onClose: () => { panel = null; } });
    show(panes[tab] ? tab : 'style');
  }

  ZN.settings = { open, applyStyle, setStyle, exportAll, importData, download, pickBackupFile, normalizePage, logoURL };
})();

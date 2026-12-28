/* A Google Drive notebook is one app-created file. The sync engine still works
   with individual pages, attachments and deletion records. Only the native host
   sees OAuth tokens. Only the file ID and display name go into syncLocation. */
(function () {
  'use strict';
  const ZN = window.ZN;
  ZN.createGoogleDrive = function ({ request, platform, bytes64, from64, CHUNK, MAX_FILE }) {
    const h = ZN.util.h, api = (method, args) => request('google.' + method, args, method === 'writeCommit' ? 900000 : undefined);
    const invalid = () => new Error('This Google Drive notebook is incomplete or invalid. Check its file version in Drive.');
    const conflict = () => new Error('Another device changed this notebook. Sync again to read the latest copy.');
    const tooBig = () => new Error('This Google Drive notebook exceeds the 100 MB preview limit. Your notes remain on this phone.');
    const validID = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(id);
    const validItem = item => item && validID(item.id) && !item.trashed && item.appProperties?.znote === 'notebook1' && typeof item.name === 'string';
    const dirNames = ['pages', 'images', 'deleted'];
    const allowed = {
      pages: /^[a-z0-9]{4,40}\.json$/i,
      images: /^[a-z0-9]{4,40}\.(json|png|jpg|gif|webp|pdf)$/i,
      deleted: /^[pi]_[a-z0-9]{4,40}_\d+\.del$/i
    };
    const cache = new WeakMap();
    function empty() {
      return { dirs: new Map(dirNames.map(key => [key, new Map()])), dirty: false };
    }
    // Build the JSON in bounded pieces to avoid a second notebook-sized string.
    async function encode(state) {
      const pieces = ['{"format":"znote-drive-1","files":['];
      let first = true, length = 0;
      for (const [dir, files] of state.dirs) for (const [name, file] of files) {
        if (!allowed[dir].test(name)) throw invalid();
        pieces.push((first ? '' : ',') + JSON.stringify([dir, name, file.lastModified]).slice(0, -1) + ',[');
        first = false;
        length += Math.ceil(file.size / 3) * 4;
        if (length > MAX_FILE) throw tooBig();
        for (let p = 0; p < file.size; p += CHUNK) {
          const data = new Uint8Array(await file.slice(p, p + CHUNK).arrayBuffer());
          pieces.push(new Blob([(p ? ',' : '') + '"' + bytes64(data) + '"']));
        }
        pieces.push(']]');
      }
      pieces.push(']}');
      const blob = new Blob(pieces, { type: 'application/json' });
      if (blob.size > MAX_FILE) throw tooBig();
      return blob;
    }
    async function decode(blob) {
      const state = empty();
      try {
        const doc = JSON.parse(await blob.text());
        if (doc.format !== 'znote-drive-1' || !Array.isArray(doc.files)) throw invalid();
        for (const row of doc.files) {
          if (!Array.isArray(row) || row.length !== 4) throw invalid();
          const [dir, name, lastModified, chunks] = row, files = state.dirs.get(dir);
          if (!files || typeof name !== 'string' || !allowed[dir].test(name) || files.has(name) ||
              !Number.isSafeInteger(lastModified) || lastModified < 0 || !Array.isArray(chunks)) throw invalid();
          const file = new File(chunks.map(chunk => {
            if (typeof chunk !== 'string' || !chunk.length || chunk.length > CHUNK * 4 / 3) throw invalid();
            return from64(chunk);
          }), name, { lastModified });
          if (dir !== 'deleted' && !file.size) throw invalid();
          if (name.endsWith('.json')) {
            const obj = JSON.parse(await file.text());
            if (!obj || obj.id + '.json' !== name || (dir === 'images' && !String(obj.file).startsWith(obj.id + '.'))) throw invalid();
          }
          files.set(name, file);
        }
        for (const [name, file] of state.dirs.get('images')) {
          if (!name.endsWith('.json')) continue;
          const info = JSON.parse(await file.text()), data = state.dirs.get('images').get(info.file);
          if (!data || data.size !== info.size || !/\.(png|jpg|gif|webp|pdf)$/i.test(info.file)) throw invalid();
        }
      } catch (_) { throw invalid(); }
      return state;
    }
    async function stat(id) {
      const meta = await api('stat', { id });
      if (!validItem(meta) || meta.id !== id || !meta.etag || !meta.version || !Number.isSafeInteger(+meta.size) || +meta.size <= 0) throw invalid();
      if (+meta.size > MAX_FILE) throw tooBig();
      return meta;
    }
    const same = (a, b) => a && a.id === b.id && a.version === b.version && a.etag === b.etag && +a.size === +b.size;
    class Directory {
      constructor(state, dir) { this.state = state; this.files = state.dirs.get(dir); this.dir = dir; }
      async *entries() { for (const name of this.files.keys()) yield [name, await this.getFileHandle(name)]; }
      async removeEntry(name) { if (this.files.delete(name)) this.state.dirty = true; }
      async getFileHandle(name, options) {
        if (!allowed[this.dir].test(name)) throw invalid();
        if (!this.files.has(name) && !options?.create) throw new DOMException('File missing.', 'NotFoundError');
        return { name, kind: 'file', mobileHandle: true, getFile: async () => this.files.get(name),
          createWritable: async () => {
            let next;
            return { write: async blob => { next = new File([blob], name); }, close: async () => {
              if (!next) throw invalid();
              this.files.set(name, next); this.state.dirty = true;
            } };
          } };
      }
    }
    class Notebook {
      constructor(id, name) {
        this.googleDrive = true; this.mobileHandle = true; this.platform = platform;
        this.kind = 'directory'; this.treeId = id; this.name = name;
        this.displayPath = 'Google Drive / ' + name;
      }
      async queryPermission() { return (await api('status')).connected ? 'granted' : 'prompt'; }
      async requestPermission() { await authorize(); return 'granted'; }
      async isSameEntry(other) { return !!this.treeId && other?.googleDrive === true && other.treeId === this.treeId; }
      async *entries() { if (this.treeId) throw new Error('Choose a new Google Drive file.'); }
      async snapshot() {
        const id = this.treeId;
        if (!id) { cache.set(this, empty()); return; }
        const meta = await stat(id), saved = cache.get(this);
        if (saved && !saved.dirty && same(saved.meta, meta)) return;
        const pieces = [];
        for (let offset = 0; offset < +meta.size; offset += CHUNK) {
          const length = Math.min(CHUNK, +meta.size - offset);
          const part = await api('read', { id, offset, length, etag: meta.etag });
          const bytes = from64(part.base64);
          if (bytes.length !== length) throw invalid();
          pieces.push(bytes);
        }
        if (!same(meta, await stat(id))) throw conflict();
        const state = await decode(new Blob(pieces));
        state.meta = meta; cache.set(this, state);
        this.name = meta.name; this.displayPath = 'Google Drive / ' + meta.name;
      }
      async getDirectoryHandle(dir) {
        if (!dirNames.includes(dir) || !cache.has(this)) throw invalid();
        return new Directory(cache.get(this), dir);
      }
      async commit() {
        const state = cache.get(this);
        if (!state) throw invalid();
        if (!state.dirty && this.treeId) return;
        const blob = await encode(state), id = this.treeId;
        if (id && !same(state.meta, await stat(id))) throw conflict();
        const args = { name: this.name, size: blob.size };
        if (id) Object.assign(args, { id, etag: state.meta.etag });
        const { writeId } = await api('writeBegin', args);
        try {
          for (let offset = 0; offset < blob.size; offset += CHUNK) {
            const chunk = new Uint8Array(await blob.slice(offset, offset + CHUNK).arrayBuffer());
            await api('writeChunk', { writeId, offset, base64: bytes64(chunk) });
          }
          const item = await api('writeCommit', { writeId });
          if (!validID(item?.id) || (id && id !== item.id) || +item.size !== blob.size || !item.version) throw invalid();
          this.treeId = item.id;
          state.dirty = false;
          // A later stat must match this exact revision to reuse the local bytes.
          state.meta = item;
        } catch (error) {
          await api('writeAbort', { writeId }).catch(() => {});
          throw error;
        }
      }
    }
    function restore(value) {
      if (!value || value.platform !== platform || value.kind !== 'directory' || !validID(value.treeId) ||
          value.googleDrive !== true || typeof value.name !== 'string') return null;
      return new Notebook(value.treeId, value.name);
    }
    async function notebooks() {
      const results = [], tokens = new Set();
      let pageToken;
      do {
        const page = await api('list', { pageToken });
        if (page.incompleteSearch || !Array.isArray(page.files) || page.files.some(item => !validItem(item))) throw invalid();
        results.push(...page.files);
        pageToken = page.nextPageToken;
        if (tokens.has(pageToken)) throw invalid();
        tokens.add(pageToken);
      } while (pageToken);
      return results.sort((a, b) => (b.modifiedTime || '').localeCompare(a.modifiedTime || ''));
    }
    let signIn;
    async function authorize() {
      if (signIn) return signIn;
      if ((await api('status')).connected) return;
      if (signIn) return signIn;
      signIn = new Promise((resolve, reject) => {
        let done = false, pending = false, timer, dialog;
        const status = h('p.set-note', { role: 'status' });
        const refresh = async () => {
          if (done || pending) return;
          clearTimeout(timer); pending = true;
          try {
            const state = await api('status');
            if (done) return;
            if (state.connected) { done = true; dialog.close(); resolve(); return; }
            button.disabled = !!state.authPending;
            status.textContent = state.error || (state.authPending ? 'Finish signing in with Google, then return to Z Note.' : 'Choose the same Google account on both phones.');
            if (state.authPending) timer = setTimeout(refresh, 1200);
          } catch (e) { status.textContent = e.message; button.disabled = false; }
          finally { pending = false; }
        };
        const button = h('button.btn.primary', { type: 'button', disabled: true, onclick: async () => {
          button.disabled = true;
          status.textContent = 'Opening Google sign-in…';
          try { await api('signIn'); await refresh(); }
          catch (e) { status.textContent = e.message; button.disabled = false; }
        } }, 'Sign in with Google');
        dialog = ZN.ui.modal({ title: 'Connect Google Drive', width: 500, body: [
          h('p.modal-text', 'Z Note requests access only to Drive files it creates or that you share with it. Signing in alone does not upload any notes.'), status, button
        ], onClose: () => {
          clearTimeout(timer);
          document.removeEventListener('visibilitychange', refresh); window.removeEventListener('focus', refresh);
          if (!done) { done = true; api('cancelSignIn').catch(() => {}); reject(new DOMException('Sign-in cancelled.', 'AbortError')); }
        } });
        document.addEventListener('visibilitychange', refresh); window.addEventListener('focus', refresh);
        refresh();
      });
      try { return await signIn; } finally { signIn = null; }
    }
    async function choose(create, progress) {
      await authorize();
      progress('Finding your Z Note files in Google Drive…');
      const items = await notebooks();
      if (create) {
        const title = await ZN.ui.prompt('Create in Google Drive', 'My notebook', {
          message: 'Give the new notebook a name. You can open it from Z Note on your other phone.', ok: 'Continue'
        });
        if (title == null) return false;
        if (!title || title.length > 100 || /[\\/\u0000-\u001f]/.test(title)) throw new Error('Enter a name of up to 100 characters without slashes.');
        const name = title + '.znote.json';
        if (items.some(x => x.name.toLowerCase() === name.toLowerCase())) throw new Error('That notebook already exists. Open it or choose another name.');
        if (!await ZN.ui.confirm('Save all notebooks on this phone, including notes, tasks, photos, receipts and trash, to “' + name + '” in My Drive? This phone will sync with that file.' +
          (ZN.sync.dir ? ' This replaces the current sync connection. The previous cloud copy stays where it is.' : ''), { title: 'Upload to Google Drive?', ok: 'Create and sync' })) return false;
        progress('Saving to Google Drive… Keep Z Note open.');
        try { return await ZN.sync.createNotebook(new Notebook('', name)); }
        catch (e) { throw new Error(e.message + ' Check Open from Google Drive before retrying. Your local notes are still here.'); }
      }
      if (!items.length) throw new Error('No Z Note files found. Create one in Google Drive on this phone or sign in with the account that created it.');
      const item = await new Promise(resolve => {
        const list = h('div.mobile-folders');
        const dialog = ZN.ui.modal({ title: 'Open from Google Drive', width: 540, body: [
          h('p.set-note', 'Choose a notebook created by Z Note. Sync the other phone first.'), list
        ], onClose: resolve });
        for (const entry of items) list.append(h('button.btn.mobile-folder', { type: 'button', onclick: () => dialog.close(entry) },
          entry.name, entry.modifiedTime ? h('small', new Date(entry.modifiedTime).toLocaleString()) : null));
      });
      if (!item) return false;
      if (ZN.sync.dir && !(ZN.sync.dir.googleDrive && ZN.sync.dir.treeId === item.id) &&
          !await ZN.ui.confirm('Switch to “' + item.name + '”? This stops syncing with your current source. Combining copies uploads your local notes and attachments to this Google Drive file.', { title: 'Switch sync location?', ok: 'Continue' })) return false;
      progress('Checking the notebook and attachments…');
      return ZN.sync.attach(new Notebook(item.id, item.name), { existing: true });
    }
    return { restore, choose, authorize, notebooks, signOut: () => api('signOut'), status: () => api('status') };
  };
})();

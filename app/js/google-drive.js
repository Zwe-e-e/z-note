/* Google Drive supports single-file notebooks and an existing notebook folder
   shared by Windows and iPhone. OAuth tokens stay native. */
(function () {
  'use strict';
  const ZN = window.ZN;
  ZN.createGoogleDrive = function ({ request, platform, bytes64, from64, CHUNK, MAX_FILE }) {
    const desktop = platform === 'windows', supportsFolder = desktop || platform === 'ios';
    const h = ZN.util.h, api = (method, args) => request('google.' + method, args, method === 'writeCommit' ? 900000 : undefined);
    const invalid = () => new Error('This Google Drive notebook is incomplete or invalid. Check its file version in Drive.');
    const conflict = () => new Error('Another device changed this notebook. Sync again to read the latest copy.');
    const tooBig = () => new Error('This Google Drive notebook exceeds the 100 MiB single-file limit. Your notes remain on this device.');
    const validID = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(id);
    const validItem = item => item && validID(item.id) && !item.trashed && item.appProperties?.znote === 'notebook1' && typeof item.name === 'string';
    const dirNames = ['pages', 'images', 'deleted'];
    const allowed = {
      pages: /^[a-z0-9]{4,40}\.json$/i,
      images: /^[a-z0-9]{4,40}\.(json|png|jpg|gif|webp|pdf)$/i,
      deleted: /^[pi]_[a-z0-9]{4,40}_\d+\.del$/i
    };
    const cache = new WeakMap();
    // znote-drive-1 stores independently padded base64 parts of up to 192 KiB.
    // CHUNK is only the native transport limit (32 KiB on Windows).
    const SNAPSHOT_CHUNK = 196608;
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
        for (let p = 0; p < file.size; p += SNAPSHOT_CHUNK) {
          const data = new Uint8Array(await file.slice(p, p + SNAPSHOT_CHUNK).arrayBuffer());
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
            if (typeof chunk !== 'string' || !chunk.length || chunk.length % 4 ||
                chunk.length > Math.ceil(SNAPSHOT_CHUNK / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(chunk)) throw invalid();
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
      let meta;
      try { meta = await api('stat', { id }); }
      catch (e) {
        if (desktop && (e.name === 'NotFoundError' || e.name === 'NotAllowedError')) {
          throw new DOMException('This account cannot open the saved Google Drive file. Check Drive trash, or right-click Source folder to sign out and reconnect with the original account.', 'NotAllowedError');
        }
        throw e;
      }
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
        return { name, kind: 'file', googleDrive: true, mobileHandle: !desktop, getFile: async () => this.files.get(name),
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
        this.googleDrive = true; this.mobileHandle = !desktop; this.platform = platform;
        this.kind = 'directory'; this.treeId = id; this.name = name;
        this.displayPath = 'Google Drive / ' + name;
      }
      async queryPermission() { return (await api('status')).connected ? 'granted' : 'prompt'; }
      async requestPermission() {
        await authorize();
        if (desktop && this.treeId) {
          // File names can collide across accounts. Verify the exact saved ID.
          const meta = await stat(this.treeId);
          if (!await ZN.ui.confirm('Resume syncing all notebooks on this PC with “' + meta.name +
              '”? This includes attachments, trash and deletions. Save a backup first.', { title: 'Reconnect Google Drive?', ok: 'Reconnect' })) return 'denied';
        }
        return 'granted';
      }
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
          if (typeof part?.base64 !== 'string' || part.base64.length !== Math.ceil(length / 3) * 4) throw invalid();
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
      async validate() {
        const state = cache.get(this);
        if (!state || !same(state.meta, await stat(this.treeId))) throw conflict();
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
    // A PC folder uses one Drive file per entry. Keep scan tokens and cached
    // bytes off the root handle that gets structured-cloned into IndexedDB.
    const folderStates = new WeakMap(), folderCacheLimit = 24 * 1024 * 1024;
    const invalidFolder = () => new Error('This Google Drive folder is incomplete or invalid. Finish syncing the original PC and try again.');
    function checkFolderName(section, name) {
      if (typeof name !== 'string' || !allowed[section].test(name) ||
          (section === 'deleted' && !Number.isSafeInteger(+name.slice(name.lastIndexOf('_') + 1, -4)))) throw invalidFolder();
    }
    function checkFolderSize(section, size) {
      if (!Number.isSafeInteger(size) || size < 0 || (!size && section !== 'deleted')) throw invalidFolder();
      if (size > MAX_FILE) throw new DOMException('This file exceeds the 100 MB Google Drive sync limit.', 'QuotaExceededError');
    }
    function checkFolderEntry(section, entry) {
      if (!validID(entry?.id) || typeof entry.version !== 'string' || !/^[1-9]\d{0,19}$/.test(entry.version) ||
          (entry.version.length === 20 && entry.version > '18446744073709551615') ||
          typeof entry.modifiedTime !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(entry.modifiedTime) ||
          !Number.isFinite(Date.parse(entry.modifiedTime))) throw invalidFolder();
      checkFolderName(section, entry.name);
      checkFolderSize(section, entry.size);
    }
    async function checkFolderJSON(section, files, name, blob, writing = false) {
      if (!/\.json$/i.test(name)) return;
      let info;
      try { info = JSON.parse(await blob.text()); } catch (_) { throw invalidFolder(); }
      if (typeof info?.id !== 'string' || info.id + '.json' !== name) throw invalidFolder();
      if (section === 'images') {
        const data = files.get(info.file);
        // On pull, sync checks the binary size before accepting remote bytes.
        // A newer local image can repair an interrupted binary/metadata upload.
        checkFolderSize(section, info.size);
        if (!data || !info.file.startsWith(info.id + '.') || !/\.(png|jpg|gif|webp|pdf)$/i.test(info.file) ||
            (writing && info.size !== data.size)) throw invalidFolder();
      }
    }
    // Reuse only the exact Drive revision. File size and modified time alone
    // cannot distinguish some same-size edits made by a PC.
    function cacheFolderFile(cache, id, item) {
      const drop = key => {
        cache.size -= cache.files.get(key).file.size;
        cache.files.delete(key);
      };
      if (cache.files.has(id)) drop(id);
      if (!item || !item.file.size || item.file.size > folderCacheLimit) return;
      while (cache.size + item.file.size > folderCacheLimit) drop(cache.files.keys().next().value);
      cache.files.set(id, item);
      cache.size += item.file.size;
    }
    class PCSection {
      constructor(state, section) {
        this.googleFolder = true; this.mobileHandle = !desktop; this.kind = 'directory';
        this.name = section; this.state = state; this.files = state.dirs.get(section);
      }
      args(name) {
        const { treeId, scanId } = this.state;
        return { treeId, scanId, section: this.name, name };
      }
      async *entries() { for (const name of this.files.keys()) yield [name, await this.getFileHandle(name)]; }
      async removeEntry(name) {
        checkFolderName(this.name, name);
        const entry = this.files.get(name);
        if (!entry) return;
        await api('folder.trash', this.args(name));
        this.files.delete(name);
        this.state.ids.delete(entry.id);
        cacheFolderFile(this.state.cache, entry.id);
      }
      async read(name) {
        const entry = this.files.get(name);
        if (!entry) throw new DOMException('File missing.', 'NotFoundError');
        const { id, size, version, modifiedTime } = entry, lastModified = Date.parse(modifiedTime);
        const saved = this.state.cache.files.get(id);
        let file = saved?.file;
        if (!file || saved.section !== this.name || saved.version !== version || file.name !== name ||
            file.size !== size || file.lastModified !== lastModified) {
          const parts = [];
          for (let offset = 0; offset < size; offset += CHUNK) {
            const length = Math.min(CHUNK, size - offset);
            const part = await api('folder.read', { ...this.args(name), offset, length });
            if (typeof part?.base64 !== 'string' || part.base64.length !== Math.ceil(length / 3) * 4) throw invalidFolder();
            const bytes = from64(part.base64);
            if (bytes.length !== length) throw invalidFolder();
            parts.push(bytes);
          }
          file = new File(parts, name, { lastModified });
        }
        // A cached JSON record may refer to a binary that has since disappeared.
        await checkFolderJSON(this.name, this.files, name, file);
        file.znoteDriveRevision = id + ':' + version;
        cacheFolderFile(this.state.cache, id, { section: this.name, version, file });
        return file;
      }
      async save(name, blob) {
        const previous = this.files.get(name);
        await checkFolderJSON(this.name, this.files, name, blob, true);
        const { writeId } = await api('folder.writeBegin', { ...this.args(name), size: blob.size });
        if (!validID(writeId)) throw invalidFolder();
        try {
          for (let offset = 0; offset < blob.size; offset += CHUNK) {
            const chunk = new Uint8Array(await blob.slice(offset, offset + CHUNK).arrayBuffer());
            await api('folder.writeChunk', { writeId, offset, base64: bytes64(chunk) });
          }
          const entry = await request('google.folder.writeCommit', { writeId }, 900000);
          checkFolderEntry(this.name, entry);
          if (entry.name !== name || entry.size !== blob.size ||
              (previous ? previous.id !== entry.id || previous.version === entry.version : this.state.ids.has(entry.id))) throw invalidFolder();
          this.files.set(name, entry);
          this.state.ids.add(entry.id);
          const file = new File([blob], name, { lastModified: Date.parse(entry.modifiedTime) });
          cacheFolderFile(this.state.cache, entry.id, { section: this.name, version: entry.version, file });
        } catch (error) {
          await api('folder.writeAbort', { writeId }).catch(() => {});
          throw error;
        }
      }
      async getFileHandle(name, options) {
        checkFolderName(this.name, name);
        if (!this.files.has(name) && !options?.create) throw new DOMException('File missing.', 'NotFoundError');
        return { name, kind: 'file', mobileHandle: !desktop, googleFolder: true, getFile: () => this.read(name),
          createWritable: async () => {
            let blob, closed = false;
            return {
              write: async value => {
                if (closed) throw new DOMException('This file writer is closed.', 'InvalidStateError');
                const next = value instanceof Blob ? value : new Blob([value]);
                checkFolderSize(this.name, next.size);
                blob = next;
              },
              close: async () => {
                if (closed || !blob) throw new DOMException('No file data is ready to save.', 'InvalidStateError');
                closed = true;
                await this.save(name, blob);
              }
            };
          } };
      }
    }
    class PCFolder {
      constructor(treeId, displayPath) {
        if (!validID(treeId)) throw invalidFolder();
        this.googleFolder = true; this.mobileHandle = !desktop; this.platform = platform;
        this.kind = 'directory'; this.treeId = treeId; this.name = 'Z Note notebook';
        this.displayPath = displayPath || 'Google Drive / ' + this.name;
      }
      async queryPermission() {
        const state = await api('status');
        return state.folderConnected === true && ((!desktop && state.folderTreeId === undefined) || state.folderTreeId === this.treeId) ? 'granted' : 'prompt';
      }
      async requestPermission() {
        await authorize(true);
        const found = await api('folder.find');
        if (found?.treeId !== this.treeId) throw new Error(desktop
          ? 'This Google account does not have the saved folder. Right-click Source folder to sign out and switch accounts.'
          : 'This Google account does not have the same PC notebook. Open Cloud sync to choose a folder.');
        if (!await ZN.ui.confirm(desktop
          ? 'Resume sync with My Drive → Z Note notebook? Changes to all notebooks on this PC, including photos, receipts, trash and deletions, will sync again. Save a backup first.'
          : 'Resume syncing with My Drive → Z Note notebook on this Google account?', { title: 'Reconnect PC folder?', ok: 'Reconnect' })) return 'denied';
        await api('folder.select', { treeId: this.treeId });
        return 'granted';
      }
      async isSameEntry(other) { return other?.googleFolder === true && other.treeId === this.treeId; }
      async snapshot() {
        const treeId = this.treeId, saved = folderStates.get(this);
        folderStates.delete(this);
        const scan = await api('folder.scan', { treeId });
        if (!validID(scan?.scanId)) throw invalidFolder();
        const dirs = new Map(), ids = new Set();
        for (const section of dirNames) {
          if (!Array.isArray(scan[section])) throw invalidFolder();
          const files = new Map(), names = new Set();
          for (const entry of scan[section]) {
            checkFolderEntry(section, entry);
            const key = entry.name.toLowerCase();
            if (names.has(key) || ids.has(entry.id)) throw invalidFolder();
            names.add(key); ids.add(entry.id); files.set(entry.name, entry);
          }
          dirs.set(section, files);
        }
        const cache = saved?.cache || { size: 0, files: new Map() };
        folderStates.set(this, { treeId, scanId: scan.scanId, dirs, ids, cache });
      }
      async validate() {
        const state = folderStates.get(this);
        if (!state) throw invalidFolder();
        await api('folder.validate', { treeId: state.treeId, scanId: state.scanId });
      }
      async getDirectoryHandle(section) {
        const state = folderStates.get(this);
        if (!state || !dirNames.includes(section)) throw invalidFolder();
        return new PCSection(state, section);
      }
    }
    function restore(value) {
      if (value?.googleFolder) {
        if (!supportsFolder || value.googleFolder !== true || value.platform !== platform || value.googleDrive || !validID(value.treeId) ||
            value.kind !== 'directory' || value.name !== 'Z Note notebook') return null;
        return new PCFolder(value.treeId, folderPath);
      }
      if (!value || value.platform !== platform || value.kind !== 'directory' || !validID(value.treeId) ||
          value.googleDrive !== true || typeof value.name !== 'string' || !value.name) return null;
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
    const folderPath = 'Google Drive / My Drive / Z Note notebook';
    let signIn, signingFolder;
    async function authorize(folder = false, startImmediately = false) {
      if (folder && !supportsFolder) throw invalid();
      const connected = state => folder ? state.folderConnected : state.connected;
      const action = method => api((folder ? 'folder.' : '') + method);
      const initial = await api('status');
      if (connected(initial)) return;
      if (signIn) {
        if (folder !== signingFolder) throw new Error('Finish the current sign-in first.');
        return signIn;
      }
      if (desktop && !folder && initial.configured === undefined) {
        throw new Error('This Windows launcher only supports existing PC folders. Update Z Note and reopen Z Note.exe to use single-file notebooks.');
      }
      const configured = state => folder ? state.folderConfigured : state.configured;
      if (desktop && !configured(initial)) {
        if (startImmediately) throw new Error('Open the current Windows release with Z Note.exe to use built-in Google sign-in.');
        if (!await ZN.ui.confirm('This copy has no built-in Google sign-in. Use a configured Z Note release, or choose a trusted Google OAuth Desktop app client JSON from a project with the Drive API enabled.', {
          title: 'Set up a custom Google client?', ok: 'Choose client JSON…'
        })) throw new DOMException('Setup cancelled.', 'AbortError');
        await api('folder.configure');
        if (!configured(await api('status'))) throw new Error('Google Drive setup is incomplete. Use a configured Windows release or check your custom Desktop app client.');
      }
      signingFolder = folder;
      signIn = new Promise((resolve, reject) => {
        let done = false, pending = false, timer, dialog;
        const status = h('p.set-note', { role: 'status' });
        const refresh = async () => {
          if (done || pending) return;
          clearTimeout(timer); pending = true;
          try {
            const state = await api('status');
            if (done) return;
            if (connected(state)) { done = true; dialog.close(); resolve(); return; }
            const waiting = folder ? state.folderAuthPending : state.authPending;
            button.disabled = !!waiting;
            button.hidden = startImmediately && !!waiting;
            status.textContent = (folder ? state.folderError : state.error) || (waiting ? 'Finish signing in with Google, then return to Z Note.' :
              folder ? 'Choose the Google account containing My Drive → Z Note notebook.' : 'Use the same Google account on each device.');
            if (waiting) timer = setTimeout(refresh, 1200);
          } catch (e) { status.textContent = e.message; button.hidden = button.disabled = false; }
          finally { pending = false; }
        };
        const start = async () => {
          button.disabled = true;
          button.hidden = startImmediately;
          status.textContent = 'Opening Google sign-in…';
          try { await action('signIn'); await refresh(); }
          catch (e) { status.textContent = e.message; button.hidden = button.disabled = false; }
        };
        const button = h('button.btn.primary', { type: 'button', disabled: true, onclick: start }, 'Sign in with Google');
        dialog = ZN.ui.modal({ title: folder ? 'Connect a PC folder' : 'Connect Google Drive', width: 500, body: [
          h('p.modal-text', desktop && folder ?
            'Google asks for permission to see, change and delete all your Drive files. Z Note limits sync to the existing My Drive → Z Note notebook folder.' : folder ?
            'To sync files added by your PC, Google asks for permission to see, change and delete all your Drive files. Z Note limits folder sync to the notebook in My Drive → Z Note notebook.' :
            'Z Note requests limited access to Drive files it creates or that you share with it. Each notebook file contains all notebooks on this device.'),
          desktop ? h('p.set-note', 'Drive for desktop is optional. Signing in does not upload notes or switch your sync location.') :
            folder ? h('p.set-note', 'This permission is optional. Close this window to keep using the single-file option. No notes will be uploaded during sign-in.') : null, status, button
        ], buttons: desktop ? [{ label: 'Cancel', quiet: true }] : undefined, onClose: () => {
          clearTimeout(timer);
          document.removeEventListener('visibilitychange', refresh); window.removeEventListener('focus', refresh);
          if (!done) { done = true; action('cancelSignIn').catch(() => {}); reject(new DOMException('Sign-in cancelled.', 'AbortError')); }
        } });
        document.addEventListener('visibilitychange', refresh); window.addEventListener('focus', refresh);
        if (startImmediately && !initial.authPending) start();
        else refresh();
      });
      try { return await signIn; } finally { signIn = null; }
    }
    async function openFolder(progress) {
      const source = ZN.sync.dir;
      await authorize(true);
      progress('Looking for My Drive → Z Note notebook…');
      const found = await api('folder.find');
      if (!validID(found?.treeId)) throw invalid();
      if (!await ZN.ui.confirm(desktop ?
          'Open “My Drive → Z Note notebook”? Save a backup and finish syncing other devices first. ' +
          (ZN.sync.dir ? 'This switches your sync location and leaves the previous copy in place. ' : '') +
          'Combining uploads all notebooks on this PC, including photos, receipts and trash. Deletions sync across devices.' :
          'Open “My Drive → Z Note notebook”? Wait for your PC to finish syncing first. ' +
          (ZN.sync.dir ? 'This switches your sync location. Your previous cloud copy stays where it is. ' : '') +
          'Changes and deletions will sync between this phone and PCs using that folder.', { title: desktop ? 'Open Google Drive folder?' : 'Open your PC notebook?', ok: 'Open folder' })) return false;
      progress('Checking pages, photos and receipts… Keep Z Note open.');
      const handle = new PCFolder(found.treeId, folderPath);
      const select = () => api('folder.select', { treeId: found.treeId });
      // Windows has a single active native selection. Serialize changing it
      // with any queued local folder operation and verify the original source.
      if (desktop) return ZN.sync.attach(handle, { existing: true, select, source });
      await select();
      return ZN.sync.attach(handle, { existing: true });
    }
    async function choose(create, progress) {
      const source = ZN.sync.dir;
      if (desktop && source?.googleFolder && !await ZN.ui.confirm(
          'This PC currently syncs with My Drive → Z Note notebook. Switching to one file stops sync with that folder and leaves the folder in place. Existing Google permissions remain in effect. Back up and finish syncing first.',
          { title: 'Switch from the PC folder?', ok: 'Continue' })) return false;
      await authorize();
      progress('Finding your Z Note files in Google Drive…');
      const items = await notebooks();
      if (create) {
        const title = await ZN.ui.prompt('Create in Google Drive', 'My notebook', {
          message: 'Name the file that will hold all your notebooks. Open it on another device using the same Google account.', ok: 'Continue'
        });
        if (title == null) return false;
        if (!title || title.length > 100 || /[\\/\u0000-\u001f]/.test(title)) throw new Error('Enter a name of up to 100 characters without slashes.');
        const name = title + '.znote.json';
        if (items.some(x => x.name.toLowerCase() === name.toLowerCase())) throw new Error('That notebook already exists. Open it or choose another name.');
        if (!await ZN.ui.confirm('Save all notebooks on this ' + (desktop ? 'PC' : 'phone') +
          ', including notes, tasks, photos, receipts and trash, to “' + name + '” in My Drive? Deletions sync across devices.' +
          (source ? ' Save a backup first. This switches your sync location and leaves the previous copy in place.' : ''), { title: 'Upload to Google Drive?', ok: 'Create and sync' })) return false;
        progress('Saving to Google Drive… Keep Z Note open.');
        try { return await ZN.sync.createNotebook(new Notebook('', name), desktop ? { source } : undefined); }
        catch (e) { throw new Error(e.message + ' Check Open from Google Drive before retrying. Your local notes are still here.'); }
      }
      if (desktop && !items.length) throw new Error('No Z Note files found. Check the Google account or choose Save on Google Drive. For an existing folder, use Open PC folder in Google Drive.');
      if (!items.length) throw new Error('No Z Note files found in this account. Copied PC folders ' + (platform === 'ios' ?
        'use “Open PC folder in Google Drive”. To import a separate copy, use Restore from a file.' :
        'need a one-time import. Use Style & data → Sync & backup → Restore from a file with a Z Note backup, then choose Create in Google Drive.'));
      const item = await new Promise(resolve => {
        const list = h(desktop ? 'div.source-path-summary' : 'div.mobile-folders');
        const dialog = ZN.ui.modal({ title: 'Open from Google Drive', width: 540, body: [
          h('p.set-note', 'Choose a file created by Z Note. Sync the other device first.'), list
        ], buttons: desktop ? [{ label: 'Cancel', quiet: true }] : undefined, onClose: resolve });
        for (const entry of items) list.append(h('button.btn.mobile-folder', { type: 'button',
          style: desktop ? { whiteSpace: 'normal', overflowWrap: 'anywhere', flexWrap: 'wrap' } : null, onclick: () => dialog.close(entry) },
          entry.name, entry.modifiedTime ? h('small', new Date(entry.modifiedTime).toLocaleString()) : null));
      });
      if (!item) return false;
      if (source && !(source.googleDrive && source.treeId === item.id) &&
          !await ZN.ui.confirm('Switch to “' + item.name + '”? Save a backup first. This stops syncing with your current source. Combining uploads all local notebooks, attachments, trash and deletions to this Google Drive file.', { title: 'Switch sync location?', ok: 'Continue' })) return false;
      progress('Checking the notebook and attachments…');
      return ZN.sync.attach(new Notebook(item.id, item.name), desktop ? { existing: true, source } : { existing: true });
    }
    // A first save creates a new file. Subsequent saves always target the
    // selected Drive ID, even if a different file has the same name.
    let saving;
    async function saveCurrent(progress) {
      const source = ZN.sync.dir;
      const checkSource = () => {
        if (source !== ZN.sync.dir) throw new Error('The source folder changed. Check the open notebook before saving again.');
      };
      progress('Checking Google Drive…');
      try { await authorize(false, true); }
      catch (error) { if (error.name === 'AbortError') return false; throw error; }
      checkSource();
      if (source?.googleDrive) {
        if (!validID(source.treeId) || source.platform !== platform || !source.snapshot) throw invalid();
        progress('Syncing with Google Drive… Keep Z Note open.');
        const ok = await ZN.sync.now(source);
        checkSource();
        if (!ok && ZN.sync.lastError) throw new Error(ZN.sync.lastError);
        return ok;
      }
      const title = await ZN.ui.prompt('Save on Google Drive', 'Z Note notebook', {
        message: 'Save all notebooks on this PC, including tasks, photos, receipts and trash, in one file in My Drive (up to 100 MiB). Changes and deletions sync across devices.' +
          (source ? ' This stops sync with the current folder and leaves its files in place.' : '') +
          ' Choose a name for the new file.',
        ok: 'Save'
      });
      if (title == null) return false;
      checkSource();
      const base = title.trim().replace(/\.znote\.json$/i, '').trim();
      if (!base || base.length > 100 || /[\\/\u0000-\u001f\u007f-\u009f]/.test(base)) {
        throw new Error('Choose a name of up to 100 characters without slashes.');
      }
      const name = base + '.znote.json';
      progress('Checking the file name in My Drive…');
      const files = await notebooks();
      checkSource();
      if (files.some(file => file.name.toLowerCase() === name.toLowerCase())) {
        throw new Error('“' + name + '” already exists in Google Drive. Right-click Source folder and choose Open from Google Drive to sync it, or choose a different name for a new copy.');
      }
      progress('Saving to Google Drive… Keep Z Note open.');
      try { return await ZN.sync.createNotebook(new Notebook('', name), { source }); }
      catch (error) {
        // A dropped reply can mean the upload succeeded. Never replay a create.
        throw new Error(error.message + ' Your notes are still on this PC. Check My Drive for “' + name + '” before trying again.');
      }
    }
    function save(progress = () => {}) {
      if (!saving) saving = saveCurrent(progress).finally(() => { saving = null; });
      return saving;
    }
    return { restore, openFolder, choose, authorize, notebooks, ...(desktop ? { save } : {}),
      signOut: () => api('signOut'), status: () => api('status') };
  };
})();

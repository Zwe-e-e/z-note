#if DEBUG && targetEnvironment(simulator)
import Foundation
import WebKit

/// Exists only in Debug simulator binaries. The CI driver creates a disposable
/// simulator first; no native bridge method, device build or release exposes it.
@MainActor
enum SimulatorSmoke {
    static func runIfRequested(in web: WKWebView) {
        let args = ProcessInfo.processInfo.arguments
        guard let phaseArg = args.first(where: { $0.hasPrefix("--znote-storage-smoke=") }),
              let runArg = args.first(where: { $0.hasPrefix("--znote-storage-run=") }) else { return }
        let phase = String(phaseArg.dropFirst("--znote-storage-smoke=".count))
        let run = String(runArg.dropFirst("--znote-storage-run=".count))
        guard ["write", "restore", "verify"].contains(phase),
              run.range(of: "^[0-9a-f]{16}$", options: .regularExpression) != nil,
              BundledAssets.isLocal(web.url) else { return }
        web.callAsyncJavaScript(probe, arguments: ["phase": phase, "run": run], in: nil, contentWorld: .page) { result in
            var report: [String: Any] = ["phase": phase, "run": run, "ok": false]
            switch result {
            case .success(let value):
                if let value = value as? [String: Any] { report.merge(value) { _, new in new } }
                else { report["error"] = "The storage probe did not return a report." }
            case .failure(let error): report["error"] = error.localizedDescription
            }
            do {
                let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                       appropriateFor: nil, create: true)
                let folder = base.appendingPathComponent("ZNote-Simulator-Smoke", isDirectory: true)
                try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                let file = folder.appendingPathComponent(run + "-" + phase + ".json")
                let data = try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
                try data.write(to: file, options: .atomic)
            } catch { NSLog("Z Note simulator probe could not save its report: %@", error.localizedDescription) }
        }
    }

    private static let probe = #"""
    const assert = (condition, message) => { if (!condition) throw new Error(message); };
    for (let attempt = 0; attempt < 200 && !(window.ZN && ZN.store && ZN.store.ready); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert(window.ZN && ZN.store && ZN.store.ready, 'The editor did not open its store.');
    const S = ZN.store, db = ZN.db, U = ZN.util;
    assert(!S.memoryOnly, 'WKWebView fell back to volatile storage.');
    await db.open();
    const bookId = 'smokebook' + run, noteId = 'smokenote' + run, imageId = 'smokeimg' + run;
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
    const title = 'Synthetic iPhone storage check ' + run;
    const checks = [];
    if (phase === 'write') {
      assert(!S.pages.has(noteId), 'Fixture IDs already exist; use a fresh disposable simulator.');
      const blob = U.dataURLToBlob(png), decoded = await U.imageSize(blob);
      assert(decoded.w === 1 && decoded.h === 1, 'WebKit could not decode the test photo.');
      const photo = await S.addImage(blob, { id: imageId, name: 'Synthetic test pixel', created: 100, mod: 900 });
      S.create({ id: bookId, type: 'notebook', title: 'Simulator-only fixtures' });
      S.create({ id: noteId, type: 'note', parentId: bookId, title, content: { blocks: [
        { id: 'text' + run, t: 'p', html: 'Saved in real WKWebView IndexedDB.' },
        { id: 'photo' + run, t: 'image', src: photo.id }
      ] } });
      S.setSetting('_simulatorSmokeRun', run);
      await S.checkpoint();
      checks.push('decoded-photo', 'saved-note-photo-and-settings');
    } else {
      const note = S.get(noteId), photo = await S.getBlob(imageId);
      assert(note && note.title === title, 'The note did not survive relaunch.');
      assert(note.content.blocks.some(b => b.src === imageId), 'The photo reference did not survive.');
      assert(photo && photo.mod === 900, 'The photo revision did not survive.');
      assert(await U.blobToDataURL(photo.blob) === png, 'The photo bytes did not survive.');
      assert(S.settings._simulatorSmokeRun === run, 'Settings did not survive.');
      checks.push('persisted-note', 'persisted-photo-bytes-and-revision', 'persisted-settings');
      if (phase === 'restore') {
        const backup = JSON.parse(JSON.stringify(await ZN.settings.exportAll()));
        assert(backup.images.find(i => i.id === imageId).mod === 900, 'Backup lost the image revision.');
        let rejected = false;
        try { await ZN.settings.importData({ app: 'znote', version: 1, pages: [note], images: [], settings: { tomb: {} } }, 'replace'); }
        catch (_) { rejected = true; }
        assert(rejected, 'Incomplete replacement backup was accepted.');
        assert((await db.get('pages', noteId)).title === title && (await db.get('blobs', imageId)).mod === 900,
          'Failed replacement changed saved notes or photos.');
        const incoming = { ...note, fav: true, mod: note.mod + 100 };
        const merged = await ZN.settings.importData({ app: 'znote', version: 1, pages: [incoming], images: [] }, 'merge');
        assert(merged.pages === 1 && (await db.get('pages', noteId)).fav === true, 'Newer metadata-only change was not restored.');
        backup.pages = backup.pages.map(p => p.id === noteId ? incoming : p);
        await ZN.settings.importData(backup, 'replace');
        checks.push('missing-photo-replacement-rejected', 'newer-favourite-merged', 'complete-backup-restored');
      } else {
        assert(note.fav === true, 'The restored favourite did not survive relaunch.');
        checks.push('restored-data-survived-app-reinstall');
      }
    }
    return { ok: true, phase, run, version: ZN.version, origin: location.origin, checks };
    """#
}
#endif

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
        guard ["write", "restore", "verify", "01-notes", "02-board", "03-tasks", "04-budget"].contains(phase),
              run.range(of: "^[0-9a-f]{16}$", options: .regularExpression) != nil,
              BundledAssets.isLocal(web.url) else { return }
        web.callAsyncJavaScript(probe, arguments: ["phase": phase, "run": run], in: nil, in: .page) { result in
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
    if (phase.startsWith('0')) {
      // The driver provisions a fresh simulator per device. Never capture the
      // storage-test notebook or an existing user's library, even by mistake.
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const until = async (test, message) => {
        for (let i = 0; i < 200; ++i) {
          if (test()) return;
          await sleep(50);
        }
        throw new Error(message);
      };
      const first = phase === '01-notes', tablet = innerWidth >= 900;
      const parentId = 'journey' + run;
      const views = {
        '01-notes': ['journal', '.sheet.note .blk'],
        '02-board': ['route', '.bi.sticky'],
        '03-tasks': ['packing', '.sheet.todo'],
        '04-budget': ['costs', '.budget-pie:not(.empty)']
      };
      const starter = ['Ideas', 'Work', 'Study & reference', 'Personal', 'Start here', 'Idea inbox',
        'Brainstorm (example)', 'This week', 'Reference clippings', 'To-do inbox'].sort();
      const sampleIds = new Set([parentId, ...Object.values(views).map(([id]) => id + run)]);
      const originals = Array.from(S.pages.values()).filter(p => !sampleIds.has(p.id));
      assert(S.settings.seeded && S.settings.seedAt && S.pages.size === starter.length + (first ? 0 : sampleIds.size) &&
        originals.every(p => !p.trashed && (p.mod || p.updated) <= S.settings.seedAt) &&
        JSON.stringify(originals.map(p => p.title).sort()) === JSON.stringify(starter) &&
        !S.settings.name && !S.settings.sidebarLogo && !ZN.sync.dir && !(await db.all('blobs')).length,
        'Screenshots require a clean simulator with only starter and sample pages.');
      if (first) {
        const localButton = () => Array.from(document.querySelectorAll('.cloud-welcome button'))
          .find(button => button.textContent.trim() === 'Use this phone for now');
        await until(localButton, 'Missing offline setup choice.');
        localButton().click();
        await until(() => !document.querySelector('.modal'), 'Setup did not close.');
        assert(await db.get('meta', 'iosSetup'), 'Offline setup not saved.');
        const { B, T } = ZN.templates;
        const add = (id, type, title, content, tags = []) =>
          S.create({ id: id + run, parentId, type, title, content, tags });
        S.create({ id: parentId, type: 'notebook', title: 'Japan trip', color: 'green', order: -1 });
        S.setSetting('expanded', { [parentId]: true });
        add('journal', 'note', 'A day in Kyoto', { blocks: [
          B('callout', 'Take the early train to Arashiyama. The bamboo path is quiet before breakfast.'),
          B('h2', 'Morning walk'),
          B('p', 'Start by the <b>Katsura River</b>. Cross the wooden bridge, then follow the path north through the gardens.'),
          B('ul', 'Tea and rice cakes by the water'),
          B('ul', 'Sketch the view from the bridge'),
          B('h2', 'Before we leave'),
          B('todo', 'Charge the camera', { checked: true }),
          B('todo', 'Pack the pocket sketchbook'),
          B('todo', 'Save an offline map'),
          B('h2', 'Evening'),
          B('p', 'Meet at the lanterns just before sunset. Look for the little noodle shop on the corner.')
        ] }, ['travel', 'kyoto']);
        const w = tablet ? 250 : 154, h = tablet ? 210 : 156, dx = w + 24, dy = h + 64;
        const stops = [
          ['Bamboo path', 'River walk', 'Green tea'],
          ['Nishiki Market', 'Pottery class', 'Lantern walk']
        ];
        const items = [];
        stops.forEach((column, i) => {
          const x = i * dx;
          items.push({ id: U.uid(), kind: 'text', x, y: 0, w, h: 40, text: i ? 'Afternoon' : 'Morning', size: 'l' });
          let prev;
          column.forEach((text, j) => {
            const card = { id: U.uid(), kind: 'sticky', text, x, y: 56 + j * dy, w, h,
              color: ['green', 'blue', 'yellow', 'orange', 'pink', 'green'][3 * i + j] };
            items.push(card);
            if (prev) items.push({ id: U.uid(), kind: 'line', a: { id: prev.id }, b: { id: card.id },
              arrow: 'end', x: 0, y: 0, w: 0, h: 0 });
            prev = card;
          });
        });
        add('route', 'board', 'Kyoto walks', { items, view: null });
        if (tablet) S.setSetting('taskLayout', 'columns');
        const day = n => U.ymd(U.addDays(new Date(), n));
        add('packing', 'todo', 'Trip checklist', { tasks: [
          T('Confirm hotel booking', { priority: 'A', due: day(0) }),
          T('Reserve train seats', { priority: 'A', due: day(1) }),
          T('Download city maps', { priority: 'B', due: day(1) }),
          T('Pack walking shoes', { priority: 'B' }),
          T('Find a tea house', { priority: 'C' }),
          T('Buy postcards', { priority: 'C' }),
          T('Check passports', { done: true, doneAt: Date.now() }),
          T('Book flights', { done: true, doneAt: Date.now() })
        ] });
        const today = U.ymd();
        add('costs', 'budget', 'Trip expenses', { currency: 'SGD', budgets: { [today.slice(0, 7)]: 120000 },
          expenses: [['Kyoto guesthouse', 'Stay', 36000], ['Rail passes', 'Travel', 21000],
            ['Market lunch', 'Food', 6500], ['Pottery workshop', 'Activities', 11500]]
            .map(([description, category, amount]) => ({ id: U.uid(), date: today, description, category, amount, attachments: [] }))
        });
        S.setSetting('_screenshotRun', run);
        await S.checkpoint();
      }
      assert(S.settings._screenshotRun === run && Array.from(sampleIds).every(id => S.pages.has(id)),
        'Missing synthetic pages for this run.');
      const [id, selector] = views[phase];
      ZN.openPage(id + run);
      const visible = () => ZN.shell.currentPage()?.id === id + run &&
        !document.querySelector('.modal') && document.querySelector('#view ' + selector)?.getClientRects().length;
      await until(visible, 'Sample page did not render.');
      await document.fonts.ready;
      if (phase === '04-budget' && !tablet) {
        document.querySelector('#view .budget-summary').scrollIntoView({ block: 'start' });
      }
      await sleep(800);
      assert(visible() && !ZN.sync.dir, 'The offline page did not settle.');
      const target = document.querySelector('#view ' + selector).getBoundingClientRect();
      assert(target.top < innerHeight && target.bottom > 0 && (phase !== '04-budget' || target.bottom <= innerHeight),
        'Sample content was outside the viewport.');
      return { ok: true, phase, run, version: ZN.version, width: innerWidth, height: innerHeight,
        checks: ['synthetic-only', 'page-visible'] };
    }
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

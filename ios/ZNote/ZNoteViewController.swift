import UIKit
import WebKit
import AuthenticationServices
import CoreFoundation

@MainActor
final class ZNoteViewController: UIViewController, WKNavigationDelegate, WKUIDelegate,
                                 WKScriptMessageHandler, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    private var web: WKWebView!
    private let assets = BundledAssets()
    private lazy var drive = OneDriveClient(presentationAnchor: { [weak self] in self?.view.window })
    private var google: GoogleDriveClient?
    private var awake = false
    private var foreground = false
    private var generation = 0
    private var requests = Set<String>()
    private var exports: [String: Export] = [:]
    private var saving: Export?
    private var saveContinuation: CheckedContinuation<Any, Error>?
    private weak var savePicker: UIDocumentPickerViewController?
    private let cacheRoot = FileManager.default.temporaryDirectory.appendingPathComponent("ZNote-Exports", isDirectory: true)
    private static let maxFile = 100 * 1024 * 1024
    private static let maxChunk = 196608

    private final class Export {
        let id: String
        let folder: URL
        let file: URL
        let size: Int
        var written = 0
        init(id: String, folder: URL, file: URL, size: Int) {
            self.id = id; self.folder = folder; self.file = file; self.size = size
        }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 0.988, green: 0.973, blue: 0.925, alpha: 1)
        // Only our own disposable export directory is cleaned. Notes live in
        // WebKit's persistent data store and are never removed here.
        try? FileManager.default.removeItem(at: cacheRoot)
        try? FileManager.default.createDirectory(at: cacheRoot, withIntermediateDirectories: true)
        var excluded = URLResourceValues(); excluded.isExcludedFromBackup = true
        var cache = cacheRoot; try? cache.setResourceValues(excluded)

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.setURLSchemeHandler(assets, forURLScheme: BundledAssets.scheme)
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = .all
        configuration.userContentController.add(WeakMessageHandler(self), name: "ZNoteIOS")
        web = WKWebView(frame: .zero, configuration: configuration)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.isOpaque = false
        web.backgroundColor = view.backgroundColor
        web.scrollView.backgroundColor = view.backgroundColor
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.allowsBackForwardNavigationGestures = false
        web.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(web)
        NSLayoutConstraint.activate([
            web.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            web.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            web.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor)
        ])
        foreground = UIApplication.shared.applicationState == .active
        web.load(URLRequest(url: BundledAssets.startURL))
    }

    func setForeground(_ active: Bool) {
        foreground = active
        UIApplication.shared.isIdleTimerDisabled = active && awake
        if !active { checkpoint() }
    }

    func checkpoint() {
        guard web != nil, BundledAssets.isLocal(web.url) else { return }
        // Native background execution is not promised; this checkpoints already
        // queued editor data when iOS gives the page a final foreground turn.
        web.evaluateJavaScript("window.ZN&&ZN.mobile&&ZN.mobile.background()", completionHandler: nil)
    }

    func close() {
        UIApplication.shared.isIdleTimerDisabled = false
        drive.close()
        google?.close()
        cancelExports(message: "File save cancelled.")
        web?.configuration.userContentController.removeScriptMessageHandler(forName: "ZNoteIOS")
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "ZNoteIOS", message.frameInfo.isMainFrame,
              message.webView === web, BundledAssets.isLocal(web.url),
              BundledAssets.isLocal(message.frameInfo.request.url),
              let raw = message.body as? String, raw.utf8.count <= 350000,
              let data = raw.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = object["id"] as? String, id.range(of: "^[a-zA-Z0-9_-]{1,80}$", options: .regularExpression) != nil,
              let method = object["method"] as? String, method.count <= 80 else { return }
        let origin = message.frameInfo.securityOrigin
        // Some WebKit releases report custom-scheme security origins as empty.
        // The actual main-frame request URL and current page must still match.
        guard (origin.protocol.isEmpty && origin.host.isEmpty) ||
              (origin.protocol == BundledAssets.scheme && origin.host == BundledAssets.host && origin.port == 0) else { return }
        let context = generation
        let key = "\(context):\(id)"
        guard requests.count < 64, requests.insert(key).inserted else { return }
        let args = object["args"] as? [String: Any] ?? [:]
        Task { [weak self] in
            guard let self else { return }
            defer { self.requests.remove(key) }
            do { self.respond(id: id, context: context, result: try await self.dispatch(method, args), error: nil) }
            catch { self.respond(id: id, context: context, result: nil, error: error) }
        }
    }

    private func dispatch(_ method: String, _ args: [String: Any]) async throws -> Any {
        if method.hasPrefix("drive.") { return try await drive.handle(method: method, args: args) }
        if method.hasPrefix("google.") {
            let client = google ?? GoogleDriveClient(presentationAnchor: { [weak self] in self?.view.window })
            google = client
            return try await client.handle(method: method, args: args)
        }
        switch method {
        case "awake.set":
            guard let enabled = args["enabled"] as? Bool else { throw invalid("Invalid keep-awake setting.") }
            awake = enabled
            UIApplication.shared.isIdleTimerDisabled = foreground && awake
            return ["enabled": awake]
        case "app.openExternal":
            guard let text = args["url"] as? String, text.count <= 8192,
                  let url = URL(string: text), ["https", "http"].contains(url.scheme?.lowercased() ?? ""),
                  url.host != nil, url.user == nil, url.password == nil else { throw invalid("Only web links can be opened.") }
            let opened = await UIApplication.shared.open(url)
            if !opened { throw invalid("No browser could open this link.") }
            return [:] as [String: String]
        case "app.copyText":
            guard let text = args["text"] as? String, text.count <= 100000 else { throw invalid("Text is too long to copy.") }
            UIPasteboard.general.string = text
            return [:] as [String: String]
        case "export.begin": return try beginExport(args)
        case "export.chunk": return try writeExport(args)
        case "export.finish": return try await finishExport(args)
        case "export.abort":
            if let id = args["writeId"] as? String, let item = exports[id] {
                if saving === item {
                    savePicker?.dismiss(animated: true)
                    finishSave(error: NativeError(name: "AbortError", message: "File save cancelled."))
                } else { discard(item) }
            }
            return [:] as [String: String]
        default: throw invalid("This iPhone operation is not supported.")
        }
    }

    private func invalid(_ message: String) -> NativeError { NativeError(name: "OperationError", message: message) }

    private func integer(_ value: Any?) throws -> Int {
        guard let value = value as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(),
              value.doubleValue.isFinite, value.doubleValue >= 0, value.doubleValue <= Double(Self.maxFile),
              value.doubleValue.rounded(.towardZero) == value.doubleValue else { throw invalid("Invalid file size or offset.") }
        return value.intValue
    }

    private func beginExport(_ args: [String: Any]) throws -> Any {
        let size = try integer(args["size"])
        guard exports.isEmpty else { throw invalid("Finish the current file save first.") }
        guard let name = args["name"] as? String, !name.isEmpty, name.count <= 180,
              name != ".", name != "..", name.rangeOfCharacter(from: CharacterSet(charactersIn: "/\\:").union(.controlCharacters)) == nil else {
            throw invalid("Invalid export file name.")
        }
        let id = UUID().uuidString
        let folder = cacheRoot.appendingPathComponent(id, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true,
                                                attributes: [.protectionKey: FileProtectionType.complete])
        let file = folder.appendingPathComponent(name)
        guard FileManager.default.createFile(atPath: file.path, contents: Data(), attributes: [.protectionKey: FileProtectionType.complete]) else {
            try? FileManager.default.removeItem(at: folder)
            throw invalid("There is not enough storage to prepare this backup.")
        }
        exports[id] = Export(id: id, folder: folder, file: file, size: size)
        return ["writeId": id]
    }

    private func writeExport(_ args: [String: Any]) throws -> Any {
        guard let id = args["writeId"] as? String, let item = exports[id], item !== saving,
              let text = args["base64"] as? String, text.utf8.count <= (Self.maxChunk / 3 * 4 + 4),
              let bytes = Data(base64Encoded: text), bytes.count <= Self.maxChunk,
              try integer(args["offset"]) == item.written, item.written + bytes.count <= item.size else {
            throw invalid("File data arrived out of order or the save has expired.")
        }
        let handle = try FileHandle(forWritingTo: item.file)
        defer { try? handle.close() }
        try handle.seekToEnd()
        try handle.write(contentsOf: bytes)
        item.written += bytes.count
        return ["written": item.written]
    }

    private func finishExport(_ args: [String: Any]) async throws -> Any {
        guard let id = args["writeId"] as? String, let item = exports[id],
              saving == nil, item.size == item.written else { throw invalid("The file is not ready to save.") }
        guard presentedViewController == nil, foreground else { throw invalid("Return to Z Note and close the current dialog, then try saving again.") }
        saving = item
        return try await withCheckedThrowingContinuation { continuation in
            saveContinuation = continuation
            let picker = UIDocumentPickerViewController(forExporting: [item.file], asCopy: true)
            picker.delegate = self
            picker.shouldShowFileExtensions = true
            picker.modalPresentationStyle = .formSheet
            savePicker = picker
            present(picker, animated: true) { [weak self, weak picker] in
                picker?.presentationController?.delegate = self
            }
        }
    }

    private func discard(_ item: Export) {
        exports.removeValue(forKey: item.id)
        try? FileManager.default.removeItem(at: item.folder)
    }

    private func finishSave(error: Error?) {
        guard let continuation = saveContinuation else { return }
        saveContinuation = nil
        let item = saving
        saving = nil; savePicker = nil
        if let item { discard(item) }
        if let error { continuation.resume(throwing: error) }
        else { continuation.resume(returning: ["saved": true]) }
    }

    private func cancelExports(message: String) {
        savePicker?.dismiss(animated: false)
        finishSave(error: NativeError(name: "AbortError", message: message))
        // A reload can interrupt export.begin/chunk before the native picker
        // exists. Clear those staging files as well as an active picker save.
        for item in Array(exports.values) { discard(item) }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard controller === savePicker else { return }
        finishSave(error: urls.isEmpty ? NativeError(name: "AbortError", message: "File save cancelled.") : nil)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        guard controller === savePicker else { return }
        finishSave(error: NativeError(name: "AbortError", message: "File save cancelled."))
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard presentationController.presentedViewController === savePicker else { return }
        finishSave(error: NativeError(name: "AbortError", message: "File save cancelled."))
    }

    private func respond(id: String, context: Int, result: Any?, error: Error?) {
        guard context == generation, BundledAssets.isLocal(web.url) else { return }
        var object: [String: Any] = ["id": id, "ok": error == nil]
        if let error {
            let native = error as? NativeError
            object["error"] = ["name": native?.name ?? "OperationError", "message": native?.message ?? "The operation could not finish. Please try again."]
        } else { object["result"] = result ?? [:] }
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object),
              let text = String(data: data, encoding: .utf8) else { return }
        // Arguments are encoded by WebKit, never interpolated as executable JS.
        web.callAsyncJavaScript("window.ZNoteIOS && window.ZNoteIOS.onmessage && window.ZNoteIOS.onmessage({data: response});",
                                arguments: ["response": text], in: nil, in: .page, completionHandler: nil)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { decisionHandler(.cancel); return }
        if BundledAssets.isLocal(url), url.path == "/index.html", navigationAction.targetFrame?.isMainFrame == true {
            decisionHandler(.allow); return
        }
        decisionHandler(.cancel)
        if navigationAction.navigationType == .linkActivated, ["https", "http"].contains(url.scheme?.lowercased() ?? ""),
           url.user == nil, url.password == nil { UIApplication.shared.open(url) }
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        generation += 1
        google?.resetEditor()
        cancelExports(message: "File save cancelled because the page changed.")
    }

#if DEBUG && targetEnvironment(simulator)
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        SimulatorSmoke.runIfRequested(in: webView)
    }
#endif

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if navigationAction.navigationType == .linkActivated, let url = navigationAction.request.url,
           ["https", "http"].contains(url.scheme?.lowercased() ?? ""), url.user == nil, url.password == nil {
            UIApplication.shared.open(url)
        }
        return nil
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        generation += 1
        google?.resetEditor()
        cancelExports(message: "The editor restarted before the file was saved.")
        let alert = UIAlertController(title: "Reopen the editor", message: "iOS stopped the editor. Saved notes remain on this phone; the most recent unsaved text may need to be entered again.", preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Reopen", style: .default) { [weak self] _ in self?.web.load(URLRequest(url: BundledAssets.startURL)) })
        if presentedViewController == nil { present(alert, animated: true) }
    }
}

@MainActor
private final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

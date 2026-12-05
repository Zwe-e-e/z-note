import Foundation
import WebKit
import UniformTypeIdentifiers
import CryptoKit

/// Serves only packaged www files. The origin must remain stable across updates:
/// changing it makes WebKit's existing local notes appear to be a new notebook.
final class BundledAssets: NSObject, WKURLSchemeHandler {
    static let scheme = "znote-app"
    static let host = "app"
    static let startURL = URL(string: "znote-app://app/index.html")!
    private let root: URL?
    private let allowed: [String: String]

    override init() {
        let directory = Bundle.main.resourceURL?.appendingPathComponent("www", isDirectory: true)
        root = directory
        if let file = directory?.appendingPathComponent("asset-manifest.json"),
           let bytes = try? Data(contentsOf: file),
           let manifest = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
           let files = manifest["files"] as? [String: String] { allowed = files }
        else { allowed = [:] }
        super.init()
    }

    static func isLocal(_ url: URL?) -> Bool {
        guard let url else { return false }
        return url.scheme == scheme && url.host == host && url.port == nil && url.user == nil && url.password == nil
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        let request = urlSchemeTask.request
        guard let url = request.url, Self.isLocal(url), request.httpMethod == "GET", let root else {
            urlSchemeTask.didFailWithError(URLError(.unsupportedURL)); return
        }
        let parts = url.path.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard !parts.isEmpty, parts.allSatisfy({ part in
            part != "." && part != ".." && !part.contains("\\") && !part.contains("\0")
        }) else {
            urlSchemeTask.didFailWithError(URLError(.noPermissionsToReadFile)); return
        }
        let file = parts.reduce(root) { $0.appendingPathComponent($1) }.standardizedFileURL.resolvingSymlinksInPath()
        let directory = root.standardizedFileURL.resolvingSymlinksInPath().path + "/"
        guard let expectedHash = allowed[parts.joined(separator: "/")], file.path.hasPrefix(directory),
              let data = try? Data(contentsOf: file, options: .mappedIfSafe),
              SHA256.hash(data: data).map({ String(format: "%02x", $0) }).joined() == expectedHash else {
            urlSchemeTask.didFailWithError(URLError(.fileDoesNotExist)); return
        }
        let mime: String
        switch file.pathExtension.lowercased() {
        case "js": mime = "application/javascript"
        case "css": mime = "text/css"
        case "html": mime = "text/html"
        case "json": mime = "application/json"
        default: mime = UTType(filenameExtension: file.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        }
        let headers = [
            "Content-Type": mime + ((["text/html", "text/css", "application/javascript", "application/json"].contains(mime)) ? "; charset=utf-8" : ""),
            "Content-Length": String(data.count),
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' blob: data:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
        ]
        guard let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers) else {
            urlSchemeTask.didFailWithError(URLError(.badServerResponse)); return
        }
        // Synchronous bounded bundle reads ensure no callbacks race a stop request.
        urlSchemeTask.didReceive(response)
        urlSchemeTask.didReceive(data)
        urlSchemeTask.didFinish()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        // No asynchronous resource work survives start(_:).
    }
}

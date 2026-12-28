import Foundation
import AuthenticationServices
import CryptoKit
import Security

/// The editor can only request tagged notebook snapshots. OAuth, bearer headers
/// and the resumable upload URL stay on the native side of the message bridge.
@MainActor
final class GoogleDriveClient: NSObject, ASWebAuthenticationPresentationContextProviding {
    private typealias Safety = GoogleDriveSafety
    private typealias Snapshot = GoogleDriveSafety.Snapshot
    private typealias JSON = [String: Any]
    private static let files = "https://www.googleapis.com/drive/v3/files"
    private static let upload = "https://www.googleapis.com/upload/drive/v3/files"
    private static let processPrefix = "ZNote-GoogleDrive-" + UUID().uuidString + "-"
    private static let clientID = Bundle.main.object(forInfoDictionaryKey: "GIDClientID") as? String ?? ""
    private static let scheme = clientID.split(separator: ".").reversed().joined(separator: ".")
    private static let redirect = scheme + ":/oauth2redirect"

    private struct Account: Codable {
        let installationID: String
        let clientID: String
        let refreshToken: String
    }

    private struct Write {
        let id: String
        let file: URL
        let expected: Snapshot?
        let metadata: Data
        let size: Int
        let created = Date()
        var written = 0
    }

    private let anchor: () -> ASPresentationAnchor?
    private let installationID: String
    private var account: Account?
    private var accessToken = ""
    private var accessExpiry = Date.distantPast
    private var authError = ""
    private var authID: UUID?
    private var authStarted: Date?
    private var authSession: ASWebAuthenticationSession?
    private var authTask: Task<Void, Never>?
    private var transfer: BoundedDriveHTTP?
    private var generation = 0
    private var closed = false
    private var busy = false
    private var observed: [String: Snapshot] = [:]
    private var pending: Write?

    init(presentationAnchor: @escaping () -> ASPresentationAnchor?) {
        anchor = presentationAnchor
        let prefs = UserDefaults.standard
        let previous = prefs.string(forKey: "ZNote.GoogleDrive.installationID")
        installationID = previous ?? UUID().uuidString
        super.init()
        Self.clearOldUploads()
        do {
            if previous == nil {
                // Keychain data may survive uninstall. Never reconnect a new installation.
                try Self.eraseAccount()
                prefs.set(installationID, forKey: "ZNote.GoogleDrive.installationID")
            } else if let saved = try Self.loadAccount(), saved.installationID == installationID,
                      saved.clientID == Self.clientID, !saved.refreshToken.isEmpty {
                account = saved
            }
        } catch { authError = Self.storageError.message }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        anchor() ?? ASPresentationAnchor()
    }

    func close() {
        closed = true
        disconnect()
    }

    func handle(method: String, args: [String: Any]) async throws -> Any {
        guard !closed else { throw CancellationError() }
        if method == "google.status" { return status() }
        if method == "google.cancelSignIn" { cancelSignIn(); return status() }
        if method == "google.signOut" {
            disconnect()
            try Self.eraseAccount()
            authError = ""
            return status()
        }
        if method == "google.signIn", authID != nil { return ["pending": true] }
        guard !busy, authID == nil else {
            throw NativeError(name: "InvalidStateError", message: "Finish the current Google Drive operation first.")
        }
        busy = true
        defer { busy = false }
        if let pending, Date().timeIntervalSince(pending.created) > 900 { discardWrite() }
        do {
            if method == "google.signIn" { return try startSignIn() }
            guard account != nil else { throw Self.loginRequired }
            switch method {
            case "google.list": return try await list(args)
            case "google.stat":
                let snapshot = try await stat(Safety.identifier(args["id"]))
                if observed.count >= 128 { observed.removeAll() }
                observed[snapshot.id] = snapshot
                var result = snapshot.metadata
                result["etag"] = snapshot.etag
                return result
            case "google.read": return try await read(args)
            case "google.writeBegin": return try begin(args)
            case "google.writeChunk": return try chunk(args)
            case "google.writeCommit": return try await commit(args)
            case "google.writeAbort":
                if let pending, args["writeId"] as? String == pending.id { discardWrite() }
                return ["aborted": true]
            default: throw NativeError(name: "NotSupportedError", message: "Unsupported Google Drive operation.")
            }
        } catch let error as NativeError { throw error }
        catch is CancellationError { throw NativeError(name: "AbortError", message: "The Google Drive operation was cancelled.") }
        catch { throw Self.networkError }
    }

    private func status() -> JSON {
        if let authStarted, Date().timeIntervalSince(authStarted) >= 900 {
            cancelSignIn()
            authError = "Google sign-in expired. Try again."
        }
        return ["connected": account != nil && authID == nil && !closed,
                "authPending": authID != nil, "error": authError]
    }

    private func startSignIn() throws -> JSON {
        guard !Self.clientID.isEmpty, anchor() != nil, account == nil else {
            throw NativeError(name: "InvalidStateError", message: "Open Z Note and disconnect any existing Google account before signing in.")
        }
        let id = UUID(), state = try Self.random(32), verifier = try Self.random(64)
        let challenge = Self.base64url(Data(SHA256.hash(data: Data(verifier.utf8))))
        let params = ["client_id": Self.clientID, "redirect_uri": Self.redirect, "response_type": "code",
                      "scope": Safety.scope, "state": state, "code_challenge": challenge,
                      "code_challenge_method": "S256", "access_type": "offline", "prompt": "consent select_account"]
        let url = URL(string: "https://accounts.google.com/o/oauth2/v2/auth?" + Self.form(params))!
        let session = ASWebAuthenticationSession(url: url, callbackURLScheme: Self.scheme) { [weak self] callback, error in
            Task { @MainActor [weak self] in
                guard let self, self.authID == id, !self.closed else { return }
                guard error == nil, let callback else {
                    self.cancelSignIn()
                    self.authError = "Google sign-in was cancelled or could not finish. Try again."
                    return
                }
                self.authTask = Task { @MainActor [weak self] in
                    guard let self else { return }
                    await self.finishSignIn(callback: callback, id: id, state: state, verifier: verifier)
                }
            }
        }
        session.presentationContextProvider = self
        authSession = session
        authID = id
        authStarted = Date()
        authError = ""
        guard session.start() else {
            cancelSignIn()
            throw NativeError(name: "InvalidStateError", message: "Google sign-in could not open. Return to Z Note and try again.")
        }
        return ["pending": true]
    }

    private func finishSignIn(callback: URL, id: UUID, state: String, verifier: String) async {
        guard authID == id, !closed else { return }
        defer {
            if authID == id {
                authID = nil
                authStarted = nil
                authSession = nil
                authTask = nil
            }
        }
        do {
            guard let started = authStarted, Date().timeIntervalSince(started) < 900 else { throw Self.loginRequired }
            let code = try Safety.authorizationCode(from: callback, redirect: Self.redirect, state: state)
            let response = try await tokens(["grant_type": "authorization_code", "client_id": Self.clientID,
                "redirect_uri": Self.redirect, "code": code, "code_verifier": verifier])
            guard authID == id, !closed, !Task.isCancelled else { return }
            try install(response, prior: nil)
        } catch {
            if authID == id { authError = (error as? NativeError)?.message ?? "Google sign-in could not finish. Check your connection and try again." }
        }
    }

    private func cancelSignIn() {
        guard authID != nil else { return }
        authID = nil
        authStarted = nil
        authSession?.cancel()
        authSession = nil
        authTask?.cancel()
        authTask = nil
        transfer?.cancel()
    }

    // After a WebKit restart the new editor cannot finish the old editor's
    // transfer. Discard its staging file, while keeping the signed-in account.
    func resetEditor() {
        cancelSignIn()
        generation += 1
        transfer?.cancel()
        discardWrite()
        observed.removeAll()
    }

    private func disconnect() {
        resetEditor()
        accessToken = ""
        accessExpiry = .distantPast
        account = nil
    }

    private func tokens(_ params: [String: String]) async throws -> JSON {
        var request = URLRequest(url: URL(string: "https://oauth2.googleapis.com/token")!)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data(Self.form(params).utf8)
        let (data, response) = try await send(request, limit: 64 * 1024)
        guard response.statusCode == 200 else {
            if response.statusCode == 400 || response.statusCode == 401 {
                if params["grant_type"] == "refresh_token", (try? Self.json(data))?["error"] as? String == "invalid_grant" {
                    disconnect()
                    try Self.eraseAccount()
                }
                throw Self.loginRequired
            }
            throw Self.networkError
        }
        return try Self.json(data)
    }

    private func install(_ response: JSON, prior: Account?) throws {
        guard let access = response["access_token"] as? String, !access.isEmpty,
              access.utf8.allSatisfy({ (0x21...0x7e).contains($0) }),
              (response["token_type"] as? String)?.lowercased() == "bearer",
              response["scope"] == nil || response["scope"] as? String == Safety.scope,
              let refresh = response["refresh_token"] as? String ?? prior?.refreshToken, !refresh.isEmpty,
              let seconds = (response["expires_in"] as? NSNumber)?.doubleValue, seconds > 0 else { throw Self.loginRequired }
        if refresh != prior?.refreshToken {
            let saved = Account(installationID: installationID, clientID: Self.clientID, refreshToken: refresh)
            try Self.saveAccount(saved)
            account = saved
        }
        accessToken = access
        accessExpiry = Date().addingTimeInterval(min(seconds, 86400))
    }

    private func access() async throws -> String {
        guard let saved = account else { throw Self.loginRequired }
        if accessExpiry.timeIntervalSinceNow < 60 {
            let response = try await tokens(["grant_type": "refresh_token", "client_id": Self.clientID,
                                             "refresh_token": saved.refreshToken])
            try install(response, prior: saved)
        }
        return accessToken
    }

    private static func random(_ count: Int) throws -> String {
        var bytes = [UInt8](repeating: 0, count: count)
        guard SecRandomCopyBytes(kSecRandomDefault, count, &bytes) == errSecSuccess else { throw loginRequired }
        return base64url(Data(bytes))
    }

    private static func base64url(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    private static func form(_ values: [String: String]) -> String {
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        return values.map { $0.key + "=" + $0.value.addingPercentEncoding(withAllowedCharacters: allowed)! }
            .joined(separator: "&")
    }

    private static var keychainQuery: JSON {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "io.github.zweeee.znote.ios.googledrive",
         kSecAttrAccount as String: "account-v1", kSecAttrSynchronizable as String: false]
    }

    private static func loadAccount() throws -> Account? {
        var query = keychainQuery
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let code = SecItemCopyMatching(query as CFDictionary, &result)
        if code == errSecItemNotFound { return nil }
        guard code == errSecSuccess, let data = result as? Data else { throw storageError }
        return try JSONDecoder().decode(Account.self, from: data)
    }

    private static func saveAccount(_ saved: Account) throws {
        let data = try JSONEncoder().encode(saved)
        let attributes: JSON = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        let code = SecItemUpdate(keychainQuery as CFDictionary, attributes as CFDictionary)
        if code == errSecItemNotFound {
            var item = keychainQuery
            attributes.forEach { item[$0.key] = $0.value }
            guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw storageError }
        } else if code != errSecSuccess { throw storageError }
    }

    private static func eraseAccount() throws {
        let code = SecItemDelete(keychainQuery as CFDictionary)
        guard code == errSecSuccess || code == errSecItemNotFound else { throw storageError }
    }

    private static let loginRequired = NativeError(name: "NotAllowedError", message: "Sign in to Google Drive and allow access to Z Note files.")
    private static let storageError = NativeError(name: "NotAllowedError", message: "The saved Google Drive connection is unavailable. Unlock this iPhone and try again.")
    private static let networkError = NativeError(name: "NetworkError", message: "Google Drive did not confirm this operation. Check Drive before trying again. Your local notes are kept.")

    private static func json(_ data: Data) throws -> JSON {
        guard let result = try JSONSerialization.jsonObject(with: data) as? JSON else { throw Safety.invalid }
        return result
    }

    private func send(_ request: URLRequest, limit: Int) async throws -> (Data, HTTPURLResponse) {
        guard !closed else { throw CancellationError() }
        let epoch = generation, current = BoundedDriveHTTP()
        transfer = current
        defer { if transfer === current { transfer = nil } }
        let result = try await current.run(request, limit: limit, uploadFile: nil, outputFile: nil)
        guard !closed, generation == epoch, !Task.isCancelled else { throw CancellationError() }
        return result
    }

    private func checkStatus(_ status: Int) throws {
        switch status {
        case 200...299: return
        case 401: accessExpiry = .distantPast; throw Self.loginRequired
        case 403: throw NativeError(name: "NotAllowedError", message: "Google Drive denied access. Check the account, file permissions and available storage.")
        case 404: throw NativeError(name: "NotFoundError", message: "This Z Note file could not be found in Google Drive.")
        case 409, 412, 416: throw Safety.conflict
        case 429: throw NativeError(name: "NetworkError", message: "Google Drive is limiting requests. Wait a moment and sync again.")
        default: throw Self.networkError
        }
    }

    private func drive(_ method: String, id: String? = nil, query: [String: String], headers: [String: String] = [:],
                       body: Data? = nil, limit: Int = 1_048_576) async throws -> (Data, HTTPURLResponse) {
        let path = (method == "GET" ? Self.files : Self.upload) + (id.map { "/" + $0 } ?? "")
        guard let url = URL(string: path + "?" + Self.form(query)) else { throw Safety.invalidInput }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.httpBody = body
        request.setValue("Bearer " + (try await access()), forHTTPHeaderField: "Authorization")
        for (key, value) in headers { request.setValue(value, forHTTPHeaderField: key) }
        let (data, response) = try await send(request, limit: limit)
        try checkStatus(response.statusCode)
        return (data, response)
    }

    private func list(_ args: JSON) async throws -> JSON {
        var query = ["q": "trashed=false and appProperties has { key='znote' and value='notebook1' }",
                     "spaces": "drive", "fields": "incompleteSearch,nextPageToken,files(" + Safety.fields + ")", "pageSize": "100"]
        if let value = args["pageToken"] {
            guard let token = value as? String, token.utf8.count <= 16_384 else { throw Safety.invalidInput }
            query["pageToken"] = token
        }
        let (data, _) = try await drive("GET", query: query)
        let page = try Self.json(data)
        guard let rows = page["files"] as? [JSON], page["incompleteSearch"] as? Bool != true else { throw Safety.invalid }
        var result: JSON = ["files": try rows.map { try Snapshot($0).metadata }]
        if let next = page["nextPageToken"] as? String { result["nextPageToken"] = next }
        return result
    }

    private func stat(_ id: String) async throws -> Snapshot {
        let (data, response) = try await drive("GET", id: id, query: ["fields": Safety.fields])
        let snapshot = try Snapshot(Self.json(data), etag: response.value(forHTTPHeaderField: "ETag"))
        guard snapshot.id == id else { throw Safety.invalid }
        guard (1...Safety.maxFile).contains(snapshot.size) else {
            throw NativeError(name: "DataError", message: "The Google Drive notebook is empty or exceeds the 100 MB limit.")
        }
        return snapshot
    }

    private func expected(_ args: JSON) throws -> Snapshot {
        let id = try Safety.identifier(args["id"])
        guard let snapshot = observed[id], args["etag"] as? String == snapshot.etag else { throw Safety.conflict }
        return snapshot
    }

    private func read(_ args: JSON) async throws -> JSON {
        let snapshot = try expected(args)
        let offset = try Safety.integer(args["offset"]), length = try Safety.integer(args["length"])
        guard (1...Safety.maxChunk).contains(length), offset + length <= snapshot.size else { throw Safety.invalidInput }
        var headers = ["Range": "bytes=\(offset)-\(offset + length - 1)", "Accept-Encoding": "identity"]
        if let tag = snapshot.httpTag { headers["If-Match"] = tag }
        let (data, response) = try await drive("GET", id: snapshot.id, query: ["alt": "media"], headers: headers, limit: length)
        try snapshot.validateRead(status: response.statusCode, contentRange: response.value(forHTTPHeaderField: "Content-Range"),
                                  offset: offset, length: length, count: data.count)
        // The editor checks the same snapshot again after assembling all ranges.
        return ["base64": data.base64EncodedString()]
    }

    private func begin(_ args: JSON) throws -> JSON {
        guard pending == nil else { throw NativeError(name: "InvalidStateError", message: "A Google Drive upload is already in progress.") }
        let size = try Safety.integer(args["size"])
        guard size > 0, let name = args["name"] as? String else { throw Safety.invalidInput }
        let prior: Snapshot?
        let metadata: Data
        if args["id"] != nil || args["etag"] != nil {
            prior = try expected(args)
            metadata = Data()
        } else {
            prior = nil
            metadata = try Safety.creationMetadata(name)
        }
        let id = UUID().uuidString
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(Self.processPrefix + id + ".tmp")
        guard FileManager.default.createFile(atPath: file.path, contents: nil, attributes: [.protectionKey: FileProtectionType.complete]) else {
            throw NativeError(name: "QuotaExceededError", message: "There is not enough storage to prepare the Google Drive upload.")
        }
        pending = Write(id: id, file: file, expected: prior, metadata: metadata, size: size)
        return ["writeId": id]
    }

    private func chunk(_ args: JSON) throws -> JSON {
        guard var item = pending, args["writeId"] as? String == item.id,
              try Safety.integer(args["offset"]) == item.written,
              let text = args["base64"] as? String, text.utf8.count <= Safety.maxChunk / 3 * 4,
              let bytes = Data(base64Encoded: text), (1...Safety.maxChunk).contains(bytes.count),
              item.written + bytes.count <= item.size else { throw Safety.invalidInput }
        let handle = try FileHandle(forWritingTo: item.file)
        defer { try? handle.close() }
        guard try handle.seekToEnd() == UInt64(item.written) else { throw Safety.invalid }
        try handle.write(contentsOf: bytes)
        item.written += bytes.count
        pending = item
        return ["written": item.written]
    }

    private func discardWrite() {
        if let pending { try? FileManager.default.removeItem(at: pending.file) }
        pending = nil
    }

    private static func clearOldUploads() {
        let manager = FileManager.default
        let parent = manager.temporaryDirectory.standardizedFileURL.resolvingSymlinksInPath()
        guard let files = try? manager.contentsOfDirectory(at: parent, includingPropertiesForKeys: [.isRegularFileKey, .isSymbolicLinkKey]) else { return }
        for file in files where file.lastPathComponent.hasPrefix("ZNote-GoogleDrive-") &&
                !file.lastPathComponent.hasPrefix(processPrefix) && file.pathExtension == "tmp" {
            guard file.deletingLastPathComponent().standardizedFileURL == parent,
                  let values = try? file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey]),
                  values.isRegularFile == true, values.isSymbolicLink != true else { continue }
            try? manager.removeItem(at: file)
        }
    }

    private func commit(_ args: JSON) async throws -> JSON {
        guard let item = pending, args["writeId"] as? String == item.id, item.written == item.size else { throw Safety.invalidInput }
        // Never replay an unconfirmed POST. The user can reopen the list to check the result.
        defer { discardWrite() }
        if let prior = item.expected {
            observed.removeValue(forKey: prior.id)
            try prior.requireCurrent(try await stat(prior.id))
        }
        let data: Data, response: HTTPURLResponse
        if item.size > 5_000_000 {
            (data, response) = try await resumable(item)
        } else {
            (data, response) = try await smallUpload(item)
        }
        let saved = try Snapshot(Self.json(data), etag: response.value(forHTTPHeaderField: "ETag"))
        guard saved.size == item.size else { throw Safety.invalid }
        if let prior = item.expected {
            guard saved.id == prior.id, saved.version != prior.version else { throw Safety.conflict }
        }
        var result = saved.metadata
        result["etag"] = saved.etag
        return result
    }

    private func smallUpload(_ item: Write) async throws -> (Data, HTTPURLResponse) {
        let bytes = try Data(contentsOf: item.file)
        guard bytes.count == item.size else { throw Safety.invalid }
        if let prior = item.expected {
            var headers = ["Content-Type": "application/json"]
            if let tag = prior.httpTag { headers["If-Match"] = tag }
            return try await drive("PATCH", id: prior.id, query: ["uploadType": "media", "fields": Safety.fields],
                                   headers: headers, body: bytes)
        }
        let boundary = "ZNote-" + UUID().uuidString
        var body = Data("--\(boundary)\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n".utf8)
        body.append(item.metadata)
        body.append(Data("\r\n--\(boundary)\r\nContent-Type: application/json\r\n\r\n".utf8))
        body.append(bytes)
        body.append(Data("\r\n--\(boundary)--\r\n".utf8))
        return try await drive("POST", query: ["uploadType": "multipart", "fields": Safety.fields],
                               headers: ["Content-Type": "multipart/related; boundary=" + boundary], body: body)
    }

    private func resumable(_ item: Write) async throws -> (Data, HTTPURLResponse) {
        let prior = item.expected
        var headers = ["X-Upload-Content-Type": "application/json", "X-Upload-Content-Length": String(item.size)]
        if prior == nil { headers["Content-Type"] = "application/json; charset=UTF-8" }
        if let tag = prior?.httpTag { headers["If-Match"] = tag }
        let (_, start) = try await drive(prior == nil ? "POST" : "PATCH", id: prior?.id,
            query: ["uploadType": "resumable", "fields": Safety.fields], headers: headers, body: item.metadata)
        let url = try Safety.uploadSession(start.value(forHTTPHeaderField: "Location"), forID: prior?.id)
        let handle = try FileHandle(forReadingFrom: item.file)
        defer { try? handle.close() }
        var offset = 0, sent = 0, retries = 0, queryStatus = false
        while offset < item.size {
            // A session URL is a credential. Never forward an Authorization header to it.
            var request = URLRequest(url: url)
            request.httpMethod = "PUT"
            if queryStatus {
                request.httpBody = Data()
                request.setValue("bytes */\(item.size)", forHTTPHeaderField: "Content-Range")
            } else {
                let count = min(4 * 1024 * 1024, item.size - offset)
                sent = offset + count
                // A version-only comparison cannot make the final upload atomic.
                // Recheck as late as possible, including after interrupted transfers.
                if let prior, sent == item.size { try prior.requireCurrent(try await stat(prior.id)) }
                try handle.seek(toOffset: UInt64(offset))
                guard let data = try handle.read(upToCount: count), data.count == count else { throw Safety.invalid }
                request.httpBody = data
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.setValue("bytes \(offset)-\(sent - 1)/\(item.size)", forHTTPHeaderField: "Content-Range")
            }
            let data: Data, response: HTTPURLResponse
            do {
                (data, response) = try await send(request, limit: 1_048_576)
                if response.statusCode >= 500 { throw URLError(.badServerResponse) }
            } catch let error as URLError where error.code != .cancelled && retries < 2 && account != nil {
                retries += 1
                queryStatus = true
                continue
            }
            if response.statusCode == 308 {
                let next = try Safety.resumeOffset(range: response.value(forHTTPHeaderField: "Range"), sent: sent, size: item.size)
                guard next > offset || (queryStatus && next == offset) else { throw Safety.invalid }
                queryStatus = false
                offset = next
                continue
            }
            try checkStatus(response.statusCode)
            guard sent == item.size, [200, 201].contains(response.statusCode) else { throw Safety.invalid }
            return (data, response)
        }
        throw Safety.invalid
    }
}

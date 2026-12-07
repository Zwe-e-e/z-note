import Foundation
import AuthenticationServices
import CryptoKit
import Security

/// Own-drive access for the bundled editor. OAuth tokens and download URLs never enter JavaScript.
/// The Graph consent is Files.ReadWrite; the narrower selected-folder boundary is enforced here.
@MainActor
final class OneDriveClient: NSObject, ASWebAuthenticationPresentationContextProviding {
    static let redirectURI = "io.github.zweeee.znote.ios://auth"
    private static let graphBase = "https://graph.microsoft.com/v1.0"
    private static let authority = "https://login.microsoftonline.com/common/oauth2/v2.0/"
    private static let scopes = "offline_access Files.ReadWrite"
    private static let fields = "id,name,size,eTag,lastModifiedDateTime,file,folder,parentReference,remoteItem"
    private static let chunk = 196_608
    private static let maxFile = 100 * 1024 * 1024
    private static let maxCache = 200 * 1024 * 1024
    private static let keychainService = "io.github.zweeee.znote.ios.onedrive"
    private static let cacheProcessPrefix = "ZNote-OneDrive-" + UUID().uuidString + "-"

    private struct Root: Codable {
        let driveId: String
        let itemId: String
        let name: String
        let displayPath: String
    }
    // A single Keychain value atomically binds the refresh token to this account's folder grants.
    private struct Account: Codable {
        let installationID: String
        let clientID: String
        var refreshToken: String
        var driveID = ""
        var driveRootID = ""
        var label = "OneDrive"
        var roots: [String: Root] = [:]
        var selectedRoot = ""
    }
    private struct ReadSnapshot {
        let file: URL
        let etag: String
        let size: Int
        let modified: Double
        var used: Date
    }
    private final class WriteSession {
        let file: URL
        let tree: String
        let path: [String]
        let expected: String
        let itemID: String
        let size: Int
        let created = Date()
        var received = 0
        var uncertain = false
        init(file: URL, tree: String, path: [String], expected: String, itemID: String, size: Int) {
            self.file = file; self.tree = tree; self.path = path
            self.expected = expected; self.itemID = itemID; self.size = size
        }
    }
    private typealias HTTPFailure = OneDriveHTTPFailure

    private let anchor: () -> ASPresentationAnchor?
    private let installationID: String
    private let cache: URL
    private var clientID: String
    private var account: Account?
    private var accessToken = ""
    private var accessExpiry = Date.distantPast
    private var authError = ""
    private var authID: UUID?
    private var authStarted: Date?
    private var authSession: ASWebAuthenticationSession?
    private var authTask: Task<Void, Never>?
    private var closed = false
    private var generation = 0
    private var locked = false
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var browsed: Set<String> = []
    private var observed: [String: String] = [:]
    private var listed: [String: Set<String>] = [:]
    private var reads: [String: ReadSnapshot] = [:]
    private var writes: [String: WriteSession] = [:]
    private var network: [UUID: BoundedOneDriveHTTP] = [:]

    init(presentationAnchor: @escaping () -> ASPresentationAnchor?) {
        anchor = presentationAnchor
        let prefs = UserDefaults.standard
        let priorInstallation = prefs.string(forKey: "ZNote.OneDrive.installationID")
        let install = priorInstallation ?? UUID().uuidString
        installationID = install
        if priorInstallation == nil { prefs.set(install, forKey: "ZNote.OneDrive.installationID") }
        clientID = prefs.string(forKey: "ZNote.OneDrive.clientID")
            ?? (Bundle.main.object(forInfoDictionaryKey: "OneDriveClientID") as? String ?? "")
        cache = FileManager.default.temporaryDirectory.appendingPathComponent(Self.cacheProcessPrefix + UUID().uuidString, isDirectory: true)
        super.init()
        do {
            Self.clearPreviousProcessCaches()
            try FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true,
                attributes: [.protectionKey: FileProtectionType.complete])
            if priorInstallation == nil {
                // iOS may retain Keychain items after uninstall. Never silently reconnect a new install.
                try Self.eraseAccount()
            } else if let saved = try Self.loadAccount(), saved.clientID == clientID,
                      saved.installationID == installationID {
                account = saved
            }
        } catch { authError = "The saved OneDrive connection could not be opened. Unlock this iPhone and sign in again." }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        // startSignIn verifies a visible anchor before starting the system authentication session.
        anchor() ?? ASPresentationAnchor()
    }

    func close() {
        guard !closed else { return }
        closed = true; generation += 1
        cancelSignIn()
        for transfer in network.values { transfer.cancel() }
        clearTransfers()
        try? FileManager.default.removeItem(at: cache)
    }

    func handle(method: String, args: [String: Any]) async throws -> Any {
        try requireActive()
        if method == "drive.status" { return status() }
        if method == "drive.cancelSignIn" { cancelSignIn(); return status() }
        await acquire()
        defer { release() }
        try requireActive(); pruneTransfers()
        do {
            switch method {
            case "drive.configure": return try configure(args)
            case "drive.signIn": return try startSignIn()
            case "drive.signOut": try signOut(); return status()
            default:
                guard authID == nil else { throw fail("NotAllowedError", "Finish Microsoft sign-in before syncing.") }
                switch method {
                case "drive.list": return try await list(args)
                case "drive.select": return try await select(args)
                case "drive.createNotebook": return try await createNotebook(args)
                case "drive.stat": return try await stat(args)
                case "drive.mkdir": return try await mkdir(args)
                case "drive.read": return try await read(args)
                case "drive.writeBegin": return try await writeBegin(args)
                case "drive.writeChunk": return try writeChunk(args)
                case "drive.writeCommit": return try await writeCommit(args)
                case "drive.writeAbort": abort(try string(args, "writeId")); return ["aborted": true]
                case "drive.remove": return try await remove(args)
                default: throw fail("NotSupportedError", "This OneDrive operation is not supported.")
                }
            }
        } catch let error as NativeError { throw error }
        catch let error as HTTPFailure { throw mappedHTTP(error.status) }
        catch is CancellationError { throw fail("AbortError", "The OneDrive operation was cancelled. Your local notes are kept.") }
        catch {
            throw fail("NetworkError", "OneDrive could not finish this operation. Your local notes are kept. Check the connection and sync again.")
        }
    }

    private func acquire() async {
        if !locked { locked = true; return }
        await withCheckedContinuation { waiters.append($0) }
    }
    private func release() {
        if waiters.isEmpty { locked = false } else { waiters.removeFirst().resume() }
    }
    private func requireActive() throws {
        if closed { throw fail("AbortError", "This app session has closed. Reopen Z Note to continue.") }
    }
    private func check(_ expectedGeneration: Int) throws {
        try requireActive()
        if generation != expectedGeneration { throw fail("AbortError", "The OneDrive account changed. Sync again.") }
    }
    private func fail(_ name: String, _ message: String) -> NativeError { NativeError(name: name, message: message) }
    private func conflict() -> NativeError {
        fail("InvalidModificationError", "This OneDrive file changed on another device. Sync again before saving; your local notes are kept.")
    }

    private func status() -> [String: Any] {
        if let began = authStarted, Date().timeIntervalSince(began) >= 900 {
            cancelSignIn(); authError = "Sign-in expired. Tap Sign in and try again."
        }
        var result: [String: Any] = ["configured": Self.validClientID(clientID), "clientId": clientID,
            "connected": account != nil && authID == nil && !closed, "authPending": authID != nil,
            "error": authError, "accountLabel": account?.label ?? "OneDrive"]
        if let a = account, let root = a.roots[a.selectedRoot] {
            result["selectedRoot"] = rootHandle(a.selectedRoot, root)
        }
        return result
    }
    private func configure(_ args: [String: Any]) throws -> [String: Any] {
        let value = try string(args, "clientId").trimmingCharacters(in: .whitespacesAndNewlines)
        guard Self.validClientID(value) else {
            throw fail("TypeMismatchError", "Enter the Application (client) ID from your Microsoft app registration.")
        }
        if value.lowercased() != clientID.lowercased() {
            try signOut(); clientID = value
            UserDefaults.standard.set(value, forKey: "ZNote.OneDrive.clientID")
        }
        return status()
    }
    private func startSignIn() throws -> [String: Any] {
        guard Self.validClientID(clientID) else { throw fail("InvalidStateError", "Set up the Microsoft application ID first.") }
        guard anchor() != nil else { throw fail("InvalidStateError", "Open Z Note before signing in.") }
        guard authID == nil else { return ["pending": true] }
        let id = UUID(), state = try randomText(32), verifier = try randomText(64)
        let challenge = Self.base64url(Data(SHA256.hash(data: Data(verifier.utf8))))
        var url = URLComponents(string: Self.authority + "authorize")!
        url.queryItems = [URLQueryItem(name: "client_id", value: clientID), URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "redirect_uri", value: Self.redirectURI), URLQueryItem(name: "response_mode", value: "query"),
            URLQueryItem(name: "scope", value: Self.scopes), URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "code_challenge", value: challenge), URLQueryItem(name: "code_challenge_method", value: "S256"),
            URLQueryItem(name: "prompt", value: "select_account")]
        let requestedClient = clientID
        authID = id; authStarted = Date(); authError = ""
        let session = ASWebAuthenticationSession(url: url.url!, callbackURLScheme: "io.github.zweeee.znote.ios") { [weak self] callback, error in
            Task { @MainActor [weak self] in
                guard let self, self.authID == id, !self.closed else { return }
                if let error {
                    self.cancelSignIn()
                    if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
                        self.authError = "Microsoft sign-in was cancelled. Your local notes are unchanged."
                    } else {
                        self.authError = "The system sign-in window could not return to Z Note. Start sign-in again. (callback_session)"
                    }
                    return
                }
                guard let callback else {
                    self.cancelSignIn()
                    self.authError = "The system sign-in window returned no response. Start sign-in again. (callback_missing)"
                    return
                }
                self.authTask = Task { @MainActor [weak self] in
                    guard let self else { return }
                    await self.finishSignIn(callback, id: id, state: state, verifier: verifier, client: requestedClient)
                }
            }
        }
        session.presentationContextProvider = self
        authSession = session
        guard session.start() else {
            cancelSignIn(); throw fail("InvalidStateError", "Microsoft sign-in could not open. Return to Z Note and try again.")
        }
        return ["pending": true]
    }
    private func cancelSignIn() {
        if authID != nil { for transfer in network.values { transfer.cancel() } }
        authID = nil; authStarted = nil
        authSession?.cancel(); authSession = nil
        authTask?.cancel(); authTask = nil
    }
    private func finishSignIn(_ callback: URL, id: UUID, state: String, verifier: String, client: String) async {
        await acquire()
        defer { release() }
        var stage = OneDriveAuthDiagnostics.Stage.callback
        do {
            guard authID == id, clientID == client, !closed, !Task.isCancelled else { return }
            guard let began = authStarted, Date().timeIntervalSince(began) < 900,
                  let parts = URLComponents(url: callback, resolvingAgainstBaseURL: false),
                  parts.scheme == "io.github.zweeee.znote.ios", parts.host == "auth", parts.path.isEmpty,
                  parts.port == nil, parts.user == nil, parts.password == nil, parts.fragment == nil else {
                throw fail("NotAllowedError", "Microsoft returned an invalid or expired sign-in response.")
            }
            let query = parts.queryItems ?? []
            guard query.filter({ $0.name == "state" }).count == 1,
                  query.first(where: { $0.name == "state" })?.value == state else {
                throw fail("NotAllowedError", "Microsoft returned an invalid sign-in response.")
            }
            if query.contains(where: { $0.name == "error" }) {
                var diagnostic: [String: Any] = [:]
                for name in ["error", "error_description"] where query.filter({ $0.name == name }).count == 1 {
                    diagnostic[name] = query.first(where: { $0.name == name })?.value
                }
                throw OneDriveAuthDiagnostics.failure(status: 400, payload: diagnostic)
            }
            guard query.filter({ $0.name == "code" }).count == 1,
                  let code = query.first(where: { $0.name == "code" })?.value, !code.isEmpty else {
                throw fail("NotAllowedError", "Microsoft did not approve sign-in.")
            }
            stage = .tokenExchange
            let token = try await tokenRequest(["grant_type": "authorization_code", "client_id": client,
                "code": code, "redirect_uri": Self.redirectURI, "code_verifier": verifier, "scope": Self.scopes])
            guard authID == id, clientID == client, !closed, !Task.isCancelled else { return }
            stage = .tokenResponse
            let access = try checkedToken(token)
            stage = .refreshToken
            guard let refresh = token["refresh_token"] as? String, !refresh.isEmpty else {
                throw fail("NotAllowedError", "Microsoft did not return an offline session.")
            }
            let fresh = Account(installationID: installationID, clientID: client, refreshToken: refresh)
            stage = .secureStorage
            try Self.saveAccount(fresh)
            clearMemory(); account = fresh; accessToken = access; accessExpiry = expiry(token)
            generation += 1; authError = ""; authID = nil; authStarted = nil; authSession = nil; authTask = nil
        } catch {
            if authID == id {
                authID = nil; authStarted = nil; authSession = nil; authTask = nil
                authError = OneDriveAuthDiagnostics.message(for: error, stage: stage)
            }
        }
    }
    private func signOut() throws {
        cancelSignIn(); generation += 1
        clearMemory(); account = nil
        do { try Self.eraseAccount(); authError = "" }
        catch {
            authError = "The saved connection could not be removed. Unlock this iPhone and disconnect again."
            throw fail("NotAllowedError", authError)
        }
    }
    private func clearMemory() {
        accessToken = ""; accessExpiry = .distantPast
        browsed.removeAll(); observed.removeAll(); listed.removeAll(); clearTransfers()
    }
    private func save(_ value: Account) throws { try Self.saveAccount(value); account = value }
    private func checkedToken(_ token: [String: Any]) throws -> String {
        guard let access = token["access_token"] as? String, !access.isEmpty,
              (token["token_type"] as? String ?? "Bearer").lowercased() == "bearer" else {
            throw fail("NotAllowedError", "Microsoft returned an invalid sign-in response.")
        }
        return access
    }
    private func expiry(_ token: [String: Any]) -> Date {
        Date().addingTimeInterval(max(60, min(86400, (token["expires_in"] as? NSNumber)?.doubleValue ?? 3600)))
    }
    private func access() async throws -> String {
        guard var saved = account else { throw fail("NotAllowedError", "Sign in to OneDrive before syncing.") }
        if !accessToken.isEmpty && accessExpiry.timeIntervalSinceNow > 60 { return accessToken }
        do {
            let epoch = generation
            let token = try await tokenRequest(["grant_type": "refresh_token", "client_id": clientID,
                "refresh_token": saved.refreshToken, "scope": Self.scopes])
            try check(epoch)
            let access = try checkedToken(token)
            if let refresh = token["refresh_token"] as? String, !refresh.isEmpty { saved.refreshToken = refresh }
            try save(saved); accessToken = access; accessExpiry = expiry(token)
            return access
        } catch let error as HTTPFailure where error.status == 400 || error.status == 401 {
            try signOut()
            throw fail("NotAllowedError", "OneDrive sign-in expired or was revoked. Sign in again; your local notes are kept.")
        }
    }

    private func ensureDrive() async throws {
        guard let saved = account else { throw fail("NotAllowedError", "Sign in to OneDrive before syncing.") }
        if !saved.driveID.isEmpty && !saved.driveRootID.isEmpty { return }
        let drive = try await graph("GET", "/me/drive?$select=id,name")
        let driveID = try identifier(string(drive, "id"))
        let root = try await graph("GET", "/drives/" + Self.encode(driveID) + "/root?$select=" + Self.fields)
        try requireDirectory(root)
        guard var fresh = account else { throw fail("NotAllowedError", "Sign in again.") }
        fresh.driveID = driveID; fresh.driveRootID = try identifier(string(root, "id"))
        fresh.label = drive["name"] as? String ?? "OneDrive"
        try save(fresh); browsed.insert(driveID + "!" + fresh.driveRootID)
    }
    private func list(_ args: [String: Any]) async throws -> [String: Any] {
        try await ensureDrive()
        guard let saved = account else { throw fail("NotAllowedError", "Sign in again.") }
        let tree = args["treeId"] as? String ?? "", path = try paths(args)
        let drive: String, parent: [String: Any], endpoint: String
        if !tree.isEmpty {
            let grant = try root(tree); drive = grant.driveId
            parent = try await resolve(grant, path)
            endpoint = pathEndpoint(grant, path) + (path.isEmpty ? "" : ":")
        } else {
            drive = args["driveId"] as? String ?? saved.driveID
            let item = args["itemId"] as? String ?? saved.driveRootID
            guard drive == saved.driveID, item == saved.driveRootID || browsed.contains(drive + "!" + item) else {
                throw fail("NotAllowedError", "Choose a folder from the OneDrive browser.")
            }
            endpoint = try itemEndpoint(drive, item)
            parent = try await graph("GET", endpoint + "?$select=" + Self.fields)
        }
        try requireDirectory(parent)
        var next = endpoint + "/children?$select=" + Self.fields + "&$top=200"
        var entries: [[String: Any]] = [], names: Set<String> = [], pages = 0
        while !next.isEmpty {
            pages += 1
            guard pages <= 100 else { throw fail("QuotaExceededError", "This folder has too many files. Select a smaller notebook folder.") }
            let result = try await graph("GET", next)
            guard let children = result["value"] as? [[String: Any]] else { throw fail("DataError", "OneDrive returned an incomplete folder listing.") }
            for item in children {
                guard item["remoteItem"] == nil, let name = item["name"] as? String, Self.validName(name) else { continue }
                names.insert(name)
                if tree.isEmpty {
                    guard item["folder"] != nil else { continue }
                    let itemID = try identifier(string(item, "id")); browsed.insert(drive + "!" + itemID)
                    entries.append(["name": name, "kind": "directory", "driveId": drive, "itemId": itemID])
                } else {
                    try remember(tree, path + [name], item)
                    entries.append(try handleInfo(tree, path + [name], item))
                }
            }
            next = result["@odata.nextLink"] as? String ?? ""
            if !next.isEmpty { _ = try Self.graphURL(next) }
        }
        if !tree.isEmpty { listed[key(tree, path)] = names }
        return ["entries": entries, "name": parent["name"] as? String ?? saved.label,
            "driveId": drive, "itemId": try string(parent, "id")]
    }
    private func select(_ args: [String: Any]) async throws -> [String: Any] {
        try await ensureDrive()
        let drive = try identifier(string(args, "driveId")), item = try identifier(string(args, "itemId"))
        guard let saved = account, drive == saved.driveID, browsed.contains(drive + "!" + item), item != saved.driveRootID else {
            throw fail("NotAllowedError", "Browse to and select your notebook folder, not the whole OneDrive.")
        }
        let metadata = try await graph("GET", itemEndpoint(drive, item) + "?$select=" + Self.fields)
        try requireDirectory(metadata)
        let tree = drive + "!" + item
        let grant = Root(driveId: drive, itemId: item, name: try checkedName(string(metadata, "name")), displayPath: displayPath(metadata))
        guard var fresh = account else { throw fail("NotAllowedError", "Sign in again.") }
        fresh.roots[tree] = grant; fresh.selectedRoot = tree; try save(fresh)
        return rootHandle(tree, grant)
    }
    private func createNotebook(_ args: [String: Any]) async throws -> [String: Any] {
        try await ensureDrive()
        guard let saved = account else { throw fail("NotAllowedError", "Sign in again.") }
        let drive = try identifier(string(args, "driveId")), parent = try identifier(string(args, "itemId"))
        let name = try checkedName(string(args, "name"))
        let metadata = try await OneDriveNotebookCreation.create(driveID: drive, itemID: parent, name: name,
            ownDriveID: saved.driveID, driveRootID: saved.driveRootID, browsed: browsed) { method, endpoint, body in
                try await self.graph(method, endpoint, body: body, expectedStatus: method == "POST" ? 201 : nil)
            }
        let item = try identifier(string(metadata, "id")), tree = drive + "!" + item
        let grant = Root(driveId: drive, itemId: item, name: name, displayPath: displayPath(metadata))
        guard var fresh = account else { throw fail("NotAllowedError", "Sign in again.") }
        fresh.roots[tree] = grant; fresh.selectedRoot = tree
        do { try save(fresh) }
        catch {
            throw fail("NotAllowedError", "The new folder was created, but this iPhone could not save its connection. Unlock this iPhone and check OneDrive before trying again. Your local notes are kept; no folder was removed.")
        }
        browsed.insert(tree)
        return rootHandle(tree, grant)
    }
    private func stat(_ args: [String: Any]) async throws -> [String: Any] {
        let tree = try string(args, "treeId"), path = try paths(args), grant = try root(tree)
        do {
            let item = try await resolve(grant, path)
            if item["file"] != nil && observed[key(tree, path)] == nil { observed[key(tree, path)] = try etag(item) }
            return try handleInfo(tree, path, item)
        } catch let error as HTTPFailure where error.status == 404 {
            if observed[key(tree, path)] == nil { observed[key(tree, path)] = "" }
            throw error
        }
    }
    private func mkdir(_ args: [String: Any]) async throws -> [String: Any] {
        let tree = try string(args, "treeId"), path = try paths(args), name = try checkedName(string(args, "name"))
        let grant = try root(tree), child = path + [name]
        try requireDirectory(await resolve(grant, path))
        if let existing = try await optionalResolve(grant, child) {
            try requireDirectory(existing); return try handleInfo(tree, child, existing)
        }
        let endpoint = pathEndpoint(grant, path) + (path.isEmpty ? "" : ":") + "/children"
        let body: [String: Any] = ["name": name, "folder": [String: Any](), "@microsoft.graph.conflictBehavior": "fail"]
        do {
            let item = try await graph("POST", endpoint, body: JSONSerialization.data(withJSONObject: body))
            try requireDirectory(item); listed[key(tree, path)]?.insert(name)
            return try handleInfo(tree, child, item)
        } catch let error as HTTPFailure where error.status == 409 {
            let existing = try await resolve(grant, child); try requireDirectory(existing)
            return try handleInfo(tree, child, existing)
        }
    }
    private func read(_ args: [String: Any]) async throws -> [String: Any] {
        let tree = try string(args, "treeId"), path = try paths(args), grant = try root(tree)
        let offset = try integer(args, "offset", default: 0), length = try integer(args, "length", default: Self.chunk)
        guard offset >= 0, length > 0, length <= Self.chunk else { throw fail("TypeMismatchError", "Invalid file read range.") }
        let cacheKey = key(tree, path)
        if offset == 0 {
            let metadata = try await resolve(grant, path); try requireFile(metadata)
            let version = try etag(metadata), size = try integer(metadata, "size")
            guard size >= 0, size <= Self.maxFile else { throw fail("QuotaExceededError", "This file exceeds the iPhone preview’s 100 MB limit.") }
            if let expected = args["etag"] as? String, version != expected { throw conflict() }
            if reads[cacheKey]?.etag != version || reads[cacheKey]?.size != size {
                discardRead(cacheKey); try reserveCache(size)
                let file = try temporaryFile("read")
                do {
                    try await download(grant, path, to: file, size: size)
                    let after = try await resolve(grant, path)
                    guard try etag(after) == version, try string(after, "id") == string(metadata, "id") else { throw conflict() }
                    reads[cacheKey] = ReadSnapshot(file: file, etag: version, size: size, modified: try modified(metadata), used: Date())
                } catch { try? FileManager.default.removeItem(at: file); throw error }
            }
            try remember(tree, path, metadata)
        }
        guard var snapshot = reads[cacheKey] else { throw fail("InvalidStateError", "This file read expired. Sync again.") }
        if let expected = args["etag"] as? String, expected != snapshot.etag { throw conflict() }
        guard offset <= snapshot.size else { throw fail("TypeMismatchError", "Invalid file read offset.") }
        let file = try FileHandle(forReadingFrom: snapshot.file); defer { try? file.close() }
        try file.seek(toOffset: UInt64(offset))
        let data = try file.read(upToCount: min(length, snapshot.size - offset)) ?? Data()
        guard data.count == min(length, snapshot.size - offset) else { throw fail("DataError", "The file was not downloaded completely. Sync again.") }
        snapshot.used = Date(); reads[cacheKey] = snapshot
        return ["base64": data.base64EncodedString(), "offset": offset, "nextOffset": offset + data.count,
            "eof": offset + data.count == snapshot.size, "size": snapshot.size, "lastModified": snapshot.modified, "etag": snapshot.etag]
    }
    private func writeBegin(_ args: [String: Any]) async throws -> [String: Any] {
        let tree = try string(args, "treeId"), path = try paths(args), size = try integer(args, "size"), grant = try root(tree)
        guard !path.isEmpty, size >= 0, size <= Self.maxFile else { throw fail("QuotaExceededError", "Choose a file no larger than 100 MB.") }
        guard writes.count < 4 else { throw fail("InvalidStateError", "Too many file saves are pending.") }
        guard let expected = expectedVersion(tree, path) else { throw fail("InvalidStateError", "Read the OneDrive file before saving. Sync again.") }
        let current = try await optionalResolve(grant, path); try checkExpected(expected, current)
        try requireDirectory(await resolve(grant, Array(path.dropLast())))
        try reserveCache(size)
        let id = UUID().uuidString
        writes[id] = WriteSession(file: try temporaryFile("write"), tree: tree, path: path, expected: expected,
            itemID: current?["id"] as? String ?? "", size: size)
        return ["writeId": id]
    }
    private func writeChunk(_ args: [String: Any]) throws -> [String: Any] {
        let write = try writing(string(args, "writeId")), offset = try integer(args, "offset")
        let encoded = try string(args, "base64")
        guard encoded.count <= ((Self.chunk + 2) / 3) * 4, let data = Data(base64Encoded: encoded),
              data.count <= Self.chunk, !data.isEmpty, !write.uncertain,
              offset == write.received, data.count <= write.size - write.received else {
            throw fail("TypeMismatchError", "Invalid file upload chunk.")
        }
        let file = try FileHandle(forWritingTo: write.file); defer { try? file.close() }
        try file.seekToEnd(); try file.write(contentsOf: data); write.received += data.count
        return ["received": write.received]
    }
    private func writeCommit(_ args: [String: Any]) async throws -> [String: Any] {
        let id = try string(args, "writeId"), write = try writing(id), grant = try root(write.tree)
        guard !write.uncertain, write.received == write.size else { throw fail("InvalidStateError", "The file upload is incomplete or its result is unknown. Sync again.") }
        let current = try await optionalResolve(grant, write.path); try checkExpected(write.expected, current)
        guard (current?["id"] as? String ?? "") == write.itemID else { throw conflict() }
        let endpoint = pathEndpoint(grant, write.path) + ":/content" + (current == nil ? "?@microsoft.graph.conflictBehavior=fail" : "")
        let versionHeader = write.expected.isEmpty ? "If-None-Match" : "If-Match"
        let headers = ["Content-Type": "application/octet-stream", versionHeader: write.expected.isEmpty ? "*" : write.expected]
        write.uncertain = true // A failed/ambiguous PUT is never automatically replayed.
        do {
            let saved = try await graph("PUT", endpoint, headers: headers, uploadFile: write.file)
            try requireFile(saved)
            guard try integer(saved, "size") == write.size,
                  try current == nil || string(saved, "id") == write.itemID else {
                throw fail("InvalidStateError", "OneDrive returned an unexpected save result. Sync again before continuing.")
            }
            try remember(write.tree, write.path, saved)
            listed[key(write.tree, Array(write.path.dropLast()))]?.insert(write.path.last!)
            discardRead(key(write.tree, write.path))
            let result = try handleInfo(write.tree, write.path, saved); abort(id); return result
        } catch let error as HTTPFailure where [404, 409, 412].contains(error.status) {
            abort(id); throw conflict()
        } catch {
            throw fail("NetworkError", "OneDrive did not confirm the save. Your local notes are kept. Sync again to read the remote result before retrying.")
        }
    }
    private func remove(_ args: [String: Any]) async throws -> [String: Any] {
        let tree = try string(args, "treeId"), path = try paths(args), grant = try root(tree)
        guard !path.isEmpty else { throw fail("NotAllowedError", "The connected notebook folder cannot be removed.") }
        guard let current = try await optionalResolve(grant, path) else {
            observed[key(tree, path)] = ""; return ["removed": true]
        }
        try requireFile(current)
        guard let expected = expectedVersion(tree, path), !expected.isEmpty else { throw fail("InvalidStateError", "Read the OneDrive file before removing it.") }
        try checkExpected(expected, current)
        _ = try await graph("DELETE", pathEndpoint(grant, path), headers: ["If-Match": expected])
        observed[key(tree, path)] = ""; discardRead(key(tree, path))
        listed[key(tree, Array(path.dropLast()))]?.remove(path.last!)
        return ["removed": true]
    }

    private func root(_ tree: String) throws -> Root {
        guard let value = account?.roots[tree], value.driveId == account?.driveID else {
            throw fail("NotAllowedError", "Select this notebook folder again after signing in.")
        }
        return value
    }
    private func resolve(_ root: Root, _ path: [String]) async throws -> [String: Any] {
        // Resolve each ancestor inside the approved root; a shared shortcut must never redirect an operation.
        var result: [String: Any] = [:]
        for count in 0...path.count {
            result = try await graph("GET", pathEndpoint(root, Array(path.prefix(count))) + "?$select=" + Self.fields)
            if result["remoteItem"] != nil { throw fail("NotAllowedError", "Shared-folder shortcuts are not supported. Select a folder in your own OneDrive.") }
            if let parent = result["parentReference"] as? [String: Any], let drive = parent["driveId"] as? String, drive != root.driveId {
                throw fail("NotAllowedError", "The notebook location now belongs to another drive. Select the folder again.")
            }
            if count < path.count { try requireDirectory(result) }
        }
        return result
    }
    private func optionalResolve(_ root: Root, _ path: [String]) async throws -> [String: Any]? {
        do { return try await resolve(root, path) }
        catch let error as HTTPFailure where error.status == 404 { return nil }
    }
    private func pathEndpoint(_ root: Root, _ path: [String]) -> String {
        let item = "/drives/" + Self.encode(root.driveId) + "/items/" + Self.encode(root.itemId)
        return path.isEmpty ? item : item + ":/" + path.map(Self.encode).joined(separator: "/")
    }
    private func itemEndpoint(_ drive: String, _ item: String) throws -> String {
        "/drives/" + Self.encode(try identifier(drive)) + "/items/" + Self.encode(try identifier(item))
    }
    private func rootHandle(_ tree: String, _ grant: Root) -> [String: Any] {
        ["mobileHandle": true, "platform": "ios", "treeId": tree, "path": [String](),
            "name": grant.name, "kind": "directory", "displayPath": grant.displayPath]
    }
    private func handleInfo(_ tree: String, _ path: [String], _ item: [String: Any]) throws -> [String: Any] {
        var result: [String: Any] = ["mobileHandle": true, "platform": "ios", "treeId": tree, "path": path,
            "name": try checkedName(string(item, "name")), "kind": item["folder"] != nil ? "directory" : "file",
            "itemId": try identifier(string(item, "id")), "driveId": try root(tree).driveId,
            "size": (item["size"] as? NSNumber)?.intValue ?? 0, "lastModified": try modified(item), "etag": item["eTag"] as? String ?? ""]
        if path.isEmpty { result["displayPath"] = try root(tree).displayPath }
        return result
    }
    private func remember(_ tree: String, _ path: [String], _ item: [String: Any]) throws {
        if item["file"] != nil { observed[key(tree, path)] = try etag(item) }
    }
    private func expectedVersion(_ tree: String, _ path: [String]) -> String? {
        if let name = path.last, let siblings = listed[key(tree, Array(path.dropLast()))], !siblings.contains(name) { return "" }
        return observed[key(tree, path)]
    }
    private func checkExpected(_ expected: String, _ item: [String: Any]?) throws {
        if expected.isEmpty { if item != nil { throw conflict() }; return }
        guard let item else { throw conflict() }
        try requireFile(item)
        if try etag(item) != expected { throw conflict() }
    }
    private func displayPath(_ item: [String: Any]) -> String {
        let parent = item["parentReference"] as? [String: Any]
        let path = parent?["path"] as? String ?? ""
        let relative = path.range(of: "root:").map { String(path[$0.upperBound...]) } ?? ""
        return "OneDrive" + (relative.removingPercentEncoding ?? relative) + "/" + (item["name"] as? String ?? "Z Note notebook")
    }

    private func tokenRequest(_ values: [String: String]) async throws -> [String: Any] {
        var request = URLRequest(url: URL(string: Self.authority + "token")!)
        request.httpMethod = "POST"; request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data(values.sorted(by: { $0.key < $1.key }).map { Self.encode($0.key) + "=" + Self.encode($0.value) }.joined(separator: "&").utf8)
        let (data, response) = try await send(request, limit: 1024 * 1024)
        guard (200...299).contains(response.statusCode) else {
            let payload = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
            throw OneDriveAuthDiagnostics.failure(status: response.statusCode, payload: payload)
        }
        return try json(data)
    }
    private func graph(_ method: String, _ endpoint: String, body: Data? = nil,
                       headers: [String: String] = [:], uploadFile: URL? = nil, expectedStatus: Int? = nil) async throws -> [String: Any] {
        let url = try Self.graphURL(endpoint.hasPrefix("https://") ? endpoint : Self.graphBase + endpoint)
        let bearer = try await access()
        var request = URLRequest(url: url); request.httpMethod = method; request.httpBody = body
        request.setValue("Bearer " + bearer, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        let (data, response) = try await send(request, limit: 4 * 1024 * 1024, uploadFile: uploadFile)
        guard (200...299).contains(response.statusCode) else {
            if response.statusCode == 401 { accessExpiry = .distantPast }
            throw HTTPFailure(status: response.statusCode)
        }
        if let expectedStatus, response.statusCode != expectedStatus {
            throw fail("DataError", "OneDrive did not confirm a newly created folder.")
        }
        return data.isEmpty ? [:] : try json(data)
    }
    private func download(_ root: Root, _ path: [String], to file: URL, size: Int) async throws {
        var url = try Self.graphURL(Self.graphBase + pathEndpoint(root, path) + ":/content")
        var authenticated = true
        for _ in 0..<6 {
            if !authenticated { try Self.requireDownloadURL(url) }
            var request = URLRequest(url: url); request.httpMethod = "GET"
            if authenticated { request.setValue("Bearer " + (try await access()), forHTTPHeaderField: "Authorization") }
            let (_, response) = try await send(request, limit: size, outputFile: file)
            if [301, 302, 303, 307, 308].contains(response.statusCode) {
                guard let location = response.value(forHTTPHeaderField: "Location"), let next = URL(string: location, relativeTo: url)?.absoluteURL else {
                    throw fail("NetworkError", "OneDrive returned an incomplete download address.")
                }
                url = next; authenticated = false; continue
            }
            guard response.statusCode == 200 else { throw HTTPFailure(status: response.statusCode) }
            let downloaded = (try FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.intValue
            guard downloaded == size else { throw fail("DataError", "The OneDrive download was incomplete. Sync again.") }
            return
        }
        throw fail("NetworkError", "OneDrive returned too many download redirects.")
    }
    private func send(_ request: URLRequest, limit: Int, uploadFile: URL? = nil, outputFile: URL? = nil) async throws -> (Data, HTTPURLResponse) {
        try requireActive(); let epoch = generation, id = UUID()
        let transfer = BoundedOneDriveHTTP(); network[id] = transfer
        defer { network.removeValue(forKey: id) }
        let result = try await transfer.run(request, limit: limit, uploadFile: uploadFile, outputFile: outputFile)
        try check(epoch); return result
    }
    private func json(_ data: Data) throws -> [String: Any] {
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw fail("DataError", "OneDrive returned an invalid response.") }
        return object
    }
    private func mappedHTTP(_ status: Int) -> NativeError {
        switch status {
        case 400: return fail("OperationError", "Microsoft could not accept this request. Check the app setup and sync again.")
        case 401, 403: return fail("NotAllowedError", "Microsoft did not allow this operation. Sign in again or ask your organization to approve Z Note.")
        case 404: return fail("NotFoundError", "This OneDrive file or folder could not be found.")
        case 409, 412: return conflict()
        case 429: return fail("NetworkError", "OneDrive is temporarily limiting requests. Wait a moment and sync again.")
        default: return fail("NetworkError", "OneDrive could not finish this request. Your local notes are kept. Sync again later.")
        }
    }

    static func validClientID(_ value: String) -> Bool {
        value.range(of: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", options: .regularExpression) != nil
    }
    static func validName(_ value: String) -> Bool {
        OneDriveNotebookCreation.validName(value)
    }
    static func graphURL(_ value: String) throws -> URL {
        guard let url = URL(string: value), url.scheme == "https", url.host?.lowercased() == "graph.microsoft.com",
              url.port == nil || url.port == 443, url.user == nil, url.password == nil, url.fragment == nil,
              url.path.hasPrefix("/v1.0/") else { throw NativeError(name: "SecurityError", message: "OneDrive returned an unexpected API address.") }
        return url
    }
    static func requireDownloadURL(_ url: URL) throws {
        let host = url.host?.lowercased() ?? ""
        let approved = host == "graph.microsoft.com" || [".1drv.com", ".live.com", ".sharepoint.com", ".sharepoint-df.com", ".sharepointonline.com", ".onedrive.com"].contains(where: host.hasSuffix)
        guard approved, url.scheme == "https", url.port == nil || url.port == 443, url.user == nil, url.password == nil, url.fragment == nil else {
            throw NativeError(name: "SecurityError", message: "OneDrive returned an unsupported download address. No sign-in token was sent to it.")
        }
    }
    private static func encode(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"))!
    }
    private static func base64url(_ value: Data) -> String {
        value.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
    private func randomText(_ count: Int) throws -> String {
        var bytes = [UInt8](repeating: 0, count: count)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { throw fail("OperationError", "Secure sign-in could not start.") }
        return Self.base64url(Data(bytes))
    }
    private func string(_ object: [String: Any], _ key: String) throws -> String {
        guard let value = object[key] as? String, value.utf8.count <= 1_048_576 else { throw fail("TypeMismatchError", "A required OneDrive value is invalid.") }
        return value
    }
    private func integer(_ object: [String: Any], _ key: String, default fallback: Int? = nil) throws -> Int {
        guard let value = object[key] as? NSNumber else {
            if let fallback, object[key] == nil { return fallback }
            throw fail("TypeMismatchError", "Invalid OneDrive file size or offset.")
        }
        let number = value.doubleValue
        guard CFGetTypeID(value) != CFBooleanGetTypeID(), number.isFinite, number >= 0,
              number <= Double(Self.maxFile), number.rounded(.towardZero) == number else {
            throw fail("TypeMismatchError", "Invalid OneDrive file size or offset.")
        }
        return Int(number)
    }
    private func identifier(_ value: String) throws -> String {
        guard OneDriveNotebookCreation.validIdentifier(value) else { throw fail("TypeMismatchError", "Invalid OneDrive item identifier.") }
        return value
    }
    private func checkedName(_ value: String) throws -> String {
        guard Self.validName(value) else { throw fail("TypeMismatchError", "This OneDrive file name is not supported.") }; return value
    }
    private func paths(_ args: [String: Any]) throws -> [String] {
        guard let value = args["path"] else { return [] }
        guard let path = value as? [String], path.count <= 40 else { throw fail("TypeMismatchError", "The notebook path is invalid or too deep.") }
        return try path.map(checkedName)
    }
    private func key(_ tree: String, _ path: [String]) -> String { tree + "\n" + path.joined(separator: "/") }
    private func etag(_ item: [String: Any]) throws -> String {
        guard let value = item["eTag"] as? String, !value.isEmpty, value.utf8.count < 2048,
              !value.contains("\r"), !value.contains("\n") else { throw fail("DataError", "OneDrive did not provide a valid file version. Sync was stopped to protect your notes.") }
        return value
    }
    private func modified(_ item: [String: Any]) throws -> Double {
        let value = try string(item, "lastModifiedDateTime")
        let formatter = ISO8601DateFormatter(); formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let fractional = formatter.date(from: value); formatter.formatOptions = [.withInternetDateTime]
        guard let date = fractional ?? formatter.date(from: value) else { throw fail("DataError", "OneDrive did not provide a file modification time.") }
        return date.timeIntervalSince1970 * 1000
    }
    private func requireDirectory(_ item: [String: Any]) throws {
        if item["folder"] == nil || item["remoteItem"] != nil { throw fail("TypeMismatchError", "Choose an ordinary folder in your own OneDrive.") }
    }
    private func requireFile(_ item: [String: Any]) throws {
        if item["file"] == nil || item["remoteItem"] != nil { throw fail("TypeMismatchError", "This item is not a regular OneDrive file.") }
    }
    private func temporaryFile(_ prefix: String) throws -> URL {
        let file = cache.appendingPathComponent(prefix + "-" + UUID().uuidString + ".tmp")
        guard FileManager.default.createFile(atPath: file.path, contents: nil, attributes: [.protectionKey: FileProtectionType.complete]) else {
            throw fail("QuotaExceededError", "There is not enough local storage to sync this file.")
        }
        return file
    }
    private func writing(_ id: String) throws -> WriteSession {
        guard let value = writes[id] else { throw fail("InvalidStateError", "This pending file save expired. Sync again.") }; return value
    }
    private func abort(_ id: String) { if let value = writes.removeValue(forKey: id) { try? FileManager.default.removeItem(at: value.file) } }
    private func discardRead(_ key: String) { if let value = reads.removeValue(forKey: key) { try? FileManager.default.removeItem(at: value.file) } }
    private func clearTransfers() {
        for key in Array(reads.keys) { discardRead(key) }
        for id in Array(writes.keys) { abort(id) }
    }
    private func pruneTransfers() {
        for (key, value) in reads where Date().timeIntervalSince(value.used) > 600 { discardRead(key) }
        for (id, value) in writes where Date().timeIntervalSince(value.created) > 900 { abort(id) }
    }
    private func reserveCache(_ bytes: Int) throws {
        var total = reads.values.reduce(0) { $0 + $1.size } + writes.values.reduce(0) { $0 + $1.size }
        for entry in reads.sorted(by: { $0.value.used < $1.value.used }) where total + bytes > Self.maxCache {
            total -= entry.value.size; discardRead(entry.key)
        }
        guard total + bytes <= Self.maxCache else { throw fail("QuotaExceededError", "Too many transfers are pending. Finish syncing before trying again.") }
    }

    private static func clearPreviousProcessCaches() {
        // All names originate here; never follow a shortcut or traverse outside this app's temp directory.
        let parent = FileManager.default.temporaryDirectory.standardizedFileURL.resolvingSymlinksInPath()
        guard let entries = try? FileManager.default.contentsOfDirectory(at: parent,
            includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey]) else { return }
        for entry in entries where entry.lastPathComponent.hasPrefix("ZNote-OneDrive-")
            && !entry.lastPathComponent.hasPrefix(cacheProcessPrefix) {
            guard entry.deletingLastPathComponent().standardizedFileURL == parent,
                  let values = try? entry.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
                  values.isDirectory == true, values.isSymbolicLink != true else { continue }
            try? FileManager.default.removeItem(at: entry)
        }
    }

    private static var keychainQuery: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: keychainService,
            kSecAttrAccount as String: "account-v1", kSecAttrSynchronizable as String: false]
    }
    private static func loadAccount() throws -> Account? {
        var query = keychainQuery; query[kSecReturnData as String] = true; query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let code = SecItemCopyMatching(query as CFDictionary, &result)
        if code == errSecItemNotFound { return nil }
        guard code == errSecSuccess, let data = result as? Data else { throw NativeError(name: "NotAllowedError", message: "The saved OneDrive session is unavailable. Unlock this iPhone and try again.") }
        return try JSONDecoder().decode(Account.self, from: data)
    }
    private static func saveAccount(_ account: Account) throws {
        let data = try JSONEncoder().encode(account)
        let attributes: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        let result = SecItemUpdate(keychainQuery as CFDictionary, attributes as CFDictionary)
        if result == errSecItemNotFound {
            var item = keychainQuery; attributes.forEach { item[$0.key] = $0.value }
            guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw NativeError(name: "NotAllowedError", message: "OneDrive sign-in could not be saved securely on this iPhone.") }
        } else if result != errSecSuccess { throw NativeError(name: "NotAllowedError", message: "The saved OneDrive connection could not be updated securely.") }
    }
    private static func eraseAccount() throws {
        let result = SecItemDelete(keychainQuery as CFDictionary)
        if result != errSecSuccess && result != errSecItemNotFound { throw NativeError(name: "NotAllowedError", message: "The saved OneDrive session could not be removed.") }
    }
}

/// Each HTTP exchange is bounded and refuses automatic redirects. In particular, an Authorization
/// header is never forwarded to a preauthenticated OneDrive download URL. Delegates run serially.
private final class BoundedOneDriveHTTP: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    // Task cancellation can arrive from a different executor before run creates the URLSessionTask.
    // All remaining transfer state belongs to the single serial URLSession delegate queue after start.
    private let taskLock = NSLock()
    private var cancellationRequested = false
    private var session: URLSession?
    private var task: URLSessionTask?
    private var continuation: CheckedContinuation<(Data, HTTPURLResponse), Error>?
    private var response: HTTPURLResponse?
    private var output: FileHandle?
    private var data = Data()
    private var total = 0
    private var limit = 0
    private var failure: Error?

    func run(_ request: URLRequest, limit: Int, uploadFile: URL?, outputFile: URL?) async throws -> (Data, HTTPURLResponse) {
        self.limit = limit
        if let file = outputFile {
            let handle = try FileHandle(forWritingTo: file)
            do { try handle.truncate(atOffset: 0); output = handle }
            catch { try? handle.close(); throw error }
        }
        return try await withTaskCancellationHandler(operation: {
            try await withCheckedThrowingContinuation { continuation in
                self.continuation = continuation
                let config = URLSessionConfiguration.ephemeral
                config.urlCache = nil; config.httpCookieStorage = nil; config.httpShouldSetCookies = false
                config.urlCredentialStorage = nil
                config.timeoutIntervalForRequest = 45; config.timeoutIntervalForResource = 180
                let queue = OperationQueue(); queue.maxConcurrentOperationCount = 1
                let session = URLSession(configuration: config, delegate: self, delegateQueue: queue)
                self.session = session
                let task: URLSessionTask
                if let file = uploadFile { task = session.uploadTask(with: request, fromFile: file) }
                else { task = session.dataTask(with: request) }
                taskLock.lock(); self.task = task; let cancelled = cancellationRequested; taskLock.unlock()
                if cancelled { task.cancel() }
                task.resume()
            }
        }, onCancel: { self.cancel() })
    }
    func cancel() {
        taskLock.lock(); cancellationRequested = true; let current = task; taskLock.unlock()
        current?.cancel()
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let http = response as? HTTPURLResponse else { failure = URLError(.badServerResponse); completionHandler(.cancel); return }
        self.response = http
        // Redirect/error bodies are irrelevant. Still bound them independently from a zero-byte file.
        if !(200...299).contains(http.statusCode) { limit = min(1_048_576, max(limit, 16_384)) }
        if response.expectedContentLength > Int64(limit) { failure = URLError(.dataLengthExceedsMaximum); completionHandler(.cancel) }
        else { completionHandler(.allow) }
    }
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive chunk: Data) {
        guard chunk.count <= limit - total else { failure = URLError(.dataLengthExceedsMaximum); dataTask.cancel(); return }
        total += chunk.count
        do {
            if let output { try output.write(contentsOf: chunk) } else { data.append(chunk) }
        } catch { failure = error; dataTask.cancel() }
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        do { try output?.synchronize(); try output?.close() } catch { if failure == nil { failure = error } }
        output = nil
        let done = continuation; continuation = nil
        if let issue = failure ?? error { done?.resume(throwing: issue) }
        else if let response { done?.resume(returning: (data, response)) }
        else { done?.resume(throwing: URLError(.badServerResponse)) }
        taskLock.lock(); self.task = nil; taskLock.unlock()
        self.session = nil; session.finishTasksAndInvalidate()
    }
}

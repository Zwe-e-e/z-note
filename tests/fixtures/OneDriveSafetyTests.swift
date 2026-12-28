import Foundation

private enum TestFailure: Error { case failed(String) }
private func check(_ condition: Bool, _ message: String) throws {
    if !condition { throw TestFailure.failed(message) }
}
private struct Call { let method: String; let endpoint: String; let body: Data? }
private final class MockGraph {
    var calls: [Call] = []
    var parent: [String: Any] = ["id": "parent", "name": "Trips", "folder": [String: Any](), "parentReference": ["driveId": "own"]]
    var created: [String: Any] = ["id": "fresh", "name": "Z Note", "folder": [String: Any](), "parentReference": ["driveId": "own", "id": "parent"]]
    var postError: Error?
    func send(_ method: String, _ endpoint: String, _ body: Data?) async throws -> [String: Any] {
        calls.append(Call(method: method, endpoint: endpoint, body: body))
        if method == "GET" { return parent }
        if method == "POST" {
            if let postError { throw postError }
            return created
        }
        throw TestFailure.failed("Unexpected operation: " + method)
    }
    func create(drive: String = "own", parent: String = "parent", name: String = "Z Note", browsed: Set<String> = ["own!parent"]) async throws -> [String: Any] {
        try await OneDriveNotebookCreation.create(driveID: drive, itemID: parent, name: name,
            ownDriveID: "own", driveRootID: "root", browsed: browsed, request: send)
    }
}
private func expectFailure(_ name: String, _ operation: () async throws -> [String: Any]) async throws -> String {
    do { _ = try await operation() }
    catch let error as NativeError {
        try check(error.name == name, "Expected " + name + ", got " + error.name)
        return error.message
    }
    throw TestFailure.failed("Expected failure: " + name)
}

@main
private struct OneDriveSafetyTests {
    static func main() async throws {
        var passed = 0
        func done() { passed += 1 }

        let redirect = "io.github.zweeee.znote.ios://auth"
        let success = "?code=opaque%2Bcode%2F%3D&state=expected&session_state=other"
        for address in [redirect, redirect + "/"] {
            for suffix in ["", "#"] {
                let url = URL(string: address + success + suffix)!
                let code = try OneDriveSignIn.authorizationCode(from: url, expectedState: "expected")
                try check(code == "opaque+code/=", "Accept only the query code, decoded once")
            }
        }
        done()

        func rejectCallback(_ value: String, expectedState: String = "expected") throws {
            do {
                _ = try OneDriveSignIn.authorizationCode(from: URL(string: value)!, expectedState: expectedState)
                throw TestFailure.failed("Invalid callback accepted")
            } catch let error as NativeError {
                try check(error.name == "NotAllowedError" && !error.message.contains("SENSITIVE"),
                          "Invalid callback should return a safe local error")
            }
        }
        for address in ["io.github.zweeee.znote://auth", "io.github.zweeee.znote.ios://user@auth",
                        "io.github.zweeee.znote.ios://auth@elsewhere", redirect + ":443", redirect + ".test",
                        redirect + "//", redirect + "/other", redirect + "/%2F"] {
            try rejectCallback(address + success)
        }
        try rejectCallback(redirect + success + "#code=SENSITIVE")
        try rejectCallback(redirect + "#state=expected&code=SENSITIVE")
        done()

        for query in ["code=SENSITIVE", "state=wrong&code=SENSITIVE", "state=&code=value",
                      "state=expected&state=expected&code=value", "state=expected&%73tate=wrong&code=value",
                      "state=expected", "state=expected&code", "state=expected&code=",
                      "state=expected&code=one&code=two", "state=expected&code=one&%63ode=",
                      "state=expected&code=%20", "state=expected&code=bad%0Avalue",
                      "state=expected&error", "state=expected&error=", "state=expected&error=access_denied%0A",
                      "state=expected&error=one&error=two", "state=wrong&error=access_denied",
                      "state=expected&code=SENSITIVE&error=access_denied"] {
            try rejectCallback(redirect + "?" + query)
        }
        try rejectCallback(redirect + "?state=&code=value", expectedState: "")
        done()

        for category in ["access_denied", "unknown_SENSITIVE"] {
            let url = URL(string: redirect + "?state=expected&error=" + category + "&error_description=AADSTS65001%3A%20SENSITIVE#")!
            do {
                _ = try OneDriveSignIn.authorizationCode(from: url, expectedState: "expected")
                throw TestFailure.failed("OAuth error accepted as a code")
            } catch let failure as OneDriveHTTPFailure {
                let message = OneDriveAuthDiagnostics.message(for: failure, stage: .callback)
                try check(message.contains(category == "access_denied" ? category : "oauth_error")
                          && message.contains("AADSTS65001") && !message.contains("SENSITIVE"),
                          "Keep only the safe OAuth category and numeric diagnostic")
            }
        }
        done()

        let denied = OneDriveAuthDiagnostics.failure(status: 400, payload: [
            "error": "access_denied", "error_codes": [65001, "50020", "not-a-code", true],
            "error_description": "SENSITIVE account@example.test https://secret.test/token?code=secret AADSTS700016: more SENSITIVE"
        ])
        let safe = OneDriveAuthDiagnostics.message(for: denied, stage: .callback)
        try check(safe.contains("access_denied") && safe.contains("AADSTS65001") && safe.contains("AADSTS50020") && safe.contains("AADSTS700016"), "Expected allowlisted category and numeric codes")
        try check(!safe.contains("SENSITIVE") && !safe.contains("account@example") && !safe.contains("https://") && !safe.contains("secret"), "Diagnostic leaked a response value")
        done()

        let hostile = OneDriveAuthDiagnostics.failure(status: 400, payload: [
            "error": "SENSITIVE\nhttps://secret.test", "error_codes": ["123<script>", "12345678901234567890"],
            "error_description": "AADSTS1234suffix AADSTS12345678901234567890"
        ])
        let hostileMessage = OneDriveAuthDiagnostics.message(for: hostile, stage: .tokenExchange)
        try check(hostileMessage.contains("oauth_error") && !hostileMessage.contains("SENSITIVE") && !hostileMessage.contains("AADSTS"), "Malformed error values must be discarded")
        let forged = OneDriveHTTPFailure(status: 400, oauthCategory: "SENSITIVE", aadstsCodes: ["https://secret.test", "65001"])
        let forgedMessage = OneDriveAuthDiagnostics.message(for: forged, stage: .tokenExchange)
        try check(forgedMessage.contains("AADSTS65001") && !forgedMessage.contains("SENSITIVE") && !forgedMessage.contains("https://"), "Diagnostics must recheck caller-supplied values")
        done()

        let privateError = NSError(domain: "SENSITIVE", code: 1, userInfo: [NSLocalizedDescriptionKey: "SENSITIVE raw details"])
        for (stage, expected) in [(OneDriveAuthDiagnostics.Stage.callback, "callback_validation"), (.tokenExchange, "token_exchange"), (.tokenResponse, "token_response"), (.refreshToken, "missing_refresh_token"), (.secureStorage, "secure_storage")] {
            let text = OneDriveAuthDiagnostics.message(for: privateError, stage: stage)
            try check(text.contains(expected) && !text.contains("SENSITIVE"), "Expected a safe phase-specific diagnostic")
        }
        try check(OneDriveAuthDiagnostics.message(for: URLError(.notConnectedToInternet), stage: .tokenExchange).contains("(network)"), "Network error category")
        try check(OneDriveAuthDiagnostics.message(for: CancellationError(), stage: .tokenExchange).contains("cancelled"), "Cancellation category")
        done()

        let ordinary = MockGraph()
        let result = try await ordinary.create()
        try check(result["id"] as? String == "fresh", "Return the new folder")
        try check(ordinary.calls.map { $0.method } == ["GET", "POST"], "Exactly one create request")
        try check(ordinary.calls[1].endpoint == "/drives/own/items/parent/children", "Create only beneath approved parent")
        let body = try JSONSerialization.jsonObject(with: ordinary.calls[1].body!) as! [String: Any]
        try check(body["name"] as? String == "Z Note" && body["folder"] is [String: Any] && body["@microsoft.graph.conflictBehavior"] as? String == "fail", "Never rename or reuse on conflict")
        done()

        let atRoot = MockGraph()
        atRoot.parent = ["id": "root", "name": "OneDrive", "folder": [String: Any]()]
        atRoot.created["parentReference"] = ["driveId": "own", "id": "root"]
        _ = try await atRoot.create(parent: "root", browsed: [])
        try check(atRoot.calls[1].endpoint == "/drives/own/items/root/children", "Own drive root is a creation parent")
        done()

        for (drive, parent, browsed) in [("foreign", "parent", Set(["foreign!parent"])), ("own", "unseen", Set<String>()), ("own", "../escape", Set(["own!../escape"]))] {
            let mock = MockGraph()
            _ = try await expectFailure("NotAllowedError") { try await mock.create(drive: drive, parent: parent, browsed: browsed) }
            try check(mock.calls.isEmpty, "Reject unauthorized parent before any network call")
        }
        done()

        for name in ["", ".", "..", "../escape", "a/b", "a\\b", "bad\nname", "name ", "name.", String(repeating: "a", count: 256)] {
            let mock = MockGraph()
            _ = try await expectFailure("TypeMismatchError") { try await mock.create(name: name) }
            try check(mock.calls.isEmpty, "Reject invalid name before network")
        }
        done()

        for bad in [
            ["id": "parent", "folder": [String: Any](), "remoteItem": ["id": "remote"]] as [String: Any],
            ["id": "other", "folder": [String: Any]()],
            ["id": "parent", "file": [String: Any]()],
            ["id": "parent", "folder": [String: Any](), "parentReference": ["driveId": "foreign"]],
            ["id": "parent", "folder": [String: Any](), "parentReference": ["driveId": 123]]
        ] {
            let mock = MockGraph(); mock.parent = bad
            _ = try await expectFailure("NotAllowedError") { try await mock.create() }
            try check(mock.calls.map { $0.method } == ["GET"], "Do not POST under invalid, shared or moved parent")
        }
        done()

        let existing = MockGraph(); existing.postError = OneDriveHTTPFailure(status: 409)
        let conflict = try await expectFailure("InvalidModificationError") { try await existing.create() }
        try check(conflict.contains("already exists"), "Explain name conflict")
        try check(existing.calls.map { $0.method } == ["GET", "POST"], "Conflict must not fetch/reuse/write/delete existing folder")
        done()

        for fault in [URLError(.networkConnectionLost), OneDriveHTTPFailure(status: 503)] as [Error] {
            let uncertain = MockGraph(); uncertain.postError = fault
            let text = try await expectFailure("NetworkError") { try await uncertain.create() }
            try check(text.contains("may already exist"), "Tell user creation outcome is uncertain")
            try check(uncertain.calls.map { $0.method } == ["GET", "POST"], "Uncertain POST must not retry or clean up")
        }
        done()

        for change in [
            ["id": "parent"], ["id": "root"], ["id": "../escape"], ["name": "Z Note 1"],
            ["remoteItem": ["id": "remote"]], ["parentReference": ["driveId": "foreign", "id": "parent"]],
            ["parentReference": ["driveId": "own", "id": "other"]]
        ] as [[String: Any]] {
            let mock = MockGraph(); mock.created.merge(change) { _, fresh in fresh }
            _ = try await expectFailure("DataError") { try await mock.create() }
            try check(mock.calls.map { $0.method } == ["GET", "POST"], "Unexpected result must not become a grant or trigger cleanup")
        }
        let notFolder = MockGraph(); notFolder.created.removeValue(forKey: "folder")
        _ = try await expectFailure("DataError") { try await notFolder.create() }
        let alreadyBrowsed = MockGraph()
        _ = try await expectFailure("DataError") { try await alreadyBrowsed.create(browsed: ["own!parent", "own!fresh"]) }
        done()

        print("OneDrive native safety: \(passed) scenario groups passed (sign-in, diagnostics and fresh-folder creation).")
    }
}

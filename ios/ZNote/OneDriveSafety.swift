import Foundation

// Only these sanitized fields can leave the native authentication layer.
// Never retain or display Microsoft's error_description, tokens, URLs or account data.
struct OneDriveHTTPFailure: Error {
    let status: Int
    var oauthCategory: String? = nil
    var aadstsCodes: [String] = []
}

enum OneDriveAuthDiagnostics {
    enum Stage: Equatable { case callback, tokenExchange, tokenResponse, refreshToken, secureStorage }
    private static let categories: Set<String> = [
        "access_denied", "invalid_request", "unauthorized_client", "unsupported_response_type",
        "invalid_scope", "server_error", "temporarily_unavailable", "interaction_required",
        "login_required", "consent_required", "invalid_client", "invalid_grant", "invalid_resource"
    ]

    static func failure(status: Int, payload: [String: Any]) -> OneDriveHTTPFailure {
        let rawCategory = payload["error"] as? String ?? ""
        let category = categories.contains(rawCategory) ? rawCategory : "oauth_error"
        var codes = Set<String>()
        if let supplied = payload["error_codes"] as? [Any] {
            for value in supplied.prefix(10) {
                let text = (value as? String) ?? (value as? NSNumber)?.stringValue ?? ""
                if text.range(of: "^[0-9]{4,10}$", options: .regularExpression) != nil { codes.insert(text) }
            }
        }
        // The callback may carry an AADSTS code only in this text. Extract digits,
        // discard everything else, and never pass the description to the caller.
        if let description = payload["error_description"] as? String {
            let bounded = String(description.prefix(16_384))
            let expression = try! NSRegularExpression(pattern: "\\bAADSTS([0-9]{4,10})\\b")
            let nsText = bounded as NSString
            for match in expression.matches(in: bounded, range: NSRange(location: 0, length: nsText.length)).prefix(10) {
                codes.insert(nsText.substring(with: match.range(at: 1)))
            }
        }
        return OneDriveHTTPFailure(status: status, oauthCategory: category, aadstsCodes: Array(codes.sorted().prefix(3)))
    }

    static func message(for error: Error, stage: Stage) -> String {
        if error is CancellationError || (error as? URLError)?.code == .cancelled {
            return "Microsoft sign-in was cancelled. Your local notes are unchanged."
        }
        if error is URLError {
            return "The connection to Microsoft could not finish. Check your internet connection and sign in again. (network)"
        }
        if let response = error as? OneDriveHTTPFailure {
            // Recheck the category here too: callers cannot inject arbitrary text.
            let category = response.oauthCategory.flatMap { categories.contains($0) ? $0 : nil } ?? "oauth_error"
            let codes = response.aadstsCodes.filter { $0.range(of: "^[0-9]{4,10}$", options: .regularExpression) != nil }
                .prefix(3).map { "AADSTS" + $0 }
            let detail = ([category] + codes).joined(separator: "; ")
            return stage == .callback
                ? "Microsoft did not approve the sign-in request. Check Z Note's Microsoft app setup and try again. (" + detail + ")"
                : "Microsoft could not exchange the sign-in code for a session. Check Z Note's Microsoft app setup and try again. (" + detail + ")"
        }
        switch stage {
        case .callback:
            return "Microsoft returned an invalid or expired sign-in response. Start sign-in again. (callback_validation)"
        case .tokenExchange:
            return "The Microsoft session response could not be read. Check your connection and sign in again. (token_exchange)"
        case .tokenResponse:
            return "Microsoft returned an incomplete sign-in session. Sign in again. (token_response)"
        case .refreshToken:
            return "Microsoft did not allow an offline session. Sign in again and approve the requested access. (missing_refresh_token)"
        case .secureStorage:
            return "Microsoft sign-in succeeded, but this iPhone could not save the connection securely. Unlock this iPhone and sign in again. (secure_storage)"
        }
    }
}

enum OneDriveSignIn {
    static let redirectURI = "io.github.zweeee.znote.ios://auth"

    static func authorizationCode(from callback: URL, expectedState: String) throws -> String {
        let invalid = NativeError(name: "NotAllowedError", message: "Microsoft returned an invalid sign-in response.")
        // Compare the literal address before decoding query values. Allow a single
        // root slash and a trailing empty #, but never read credentials from a fragment.
        let address = callback.absoluteString.prefix { $0 != "?" }
        guard callback.baseURL == nil, address == redirectURI || address == redirectURI + "/",
              let parts = URLComponents(url: callback, resolvingAgainstBaseURL: false),
              (parts.percentEncodedFragment ?? "").isEmpty,
              let items = parts.queryItems else { throw invalid }

        let states = items.filter { $0.name == "state" }
        let codes = items.filter { $0.name == "code" }
        let errors = items.filter { $0.name == "error" }
        guard !expectedState.isEmpty, states.count == 1, states[0].value == expectedState,
              codes.count + errors.count == 1 else { throw invalid }

        if let item = errors.first {
            guard let category = item.value,
                  category.range(of: "^[A-Za-z0-9_.-]+\\z", options: .regularExpression) != nil else { throw invalid }
            var payload = ["error": category]
            let descriptions = items.filter { $0.name == "error_description" }
            if descriptions.count == 1 { payload["error_description"] = descriptions[0].value }
            throw OneDriveAuthDiagnostics.failure(status: 400, payload: payload)
        }
        guard let code = codes.first?.value, !code.isEmpty,
              code.utf8.allSatisfy({ (0x21...0x7e).contains($0) }) else { throw invalid }
        return code
    }
}

enum OneDriveNotebookCreation {
    typealias Request = (_ method: String, _ endpoint: String, _ body: Data?) async throws -> [String: Any]

    static func validIdentifier(_ value: String) -> Bool {
        value.range(of: "^[A-Za-z0-9!._-]{1,256}$", options: .regularExpression) != nil
    }
    static func validName(_ value: String) -> Bool {
        guard !value.isEmpty, value.utf16.count <= 255, value != ".", value != "..",
              !value.hasSuffix("."), !value.hasSuffix(" ") else { return false }
        return !value.unicodeScalars.contains { $0.value < 32 || $0.value == 127 || "/\\:*?\"<>|".unicodeScalars.contains($0) }
    }
    private static func encode(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"))!
    }
    private static func reject(_ message: String) -> NativeError {
        NativeError(name: "NotAllowedError", message: message)
    }

    // A failed/ambiguous POST is never replayed, reused or deleted. The caller
    // grants access only after this verifies the newly created container.
    static func create(driveID: String, itemID: String, name: String, ownDriveID: String,
                       driveRootID: String, browsed: Set<String>, request: Request) async throws -> [String: Any] {
        guard validIdentifier(driveID), validIdentifier(itemID), driveID == ownDriveID,
              itemID == driveRootID || browsed.contains(driveID + "!" + itemID) else {
            throw reject("Choose the parent folder in your own OneDrive first.")
        }
        guard validName(name) else { throw NativeError(name: "TypeMismatchError", message: "Choose a valid name for the new notebook folder.") }
        let endpoint = "/drives/" + encode(driveID) + "/items/" + encode(itemID)
        let parent = try await request("GET", endpoint + "?$select=id,name,folder,parentReference,remoteItem", nil)
        let parentReference = parent["parentReference"] as? [String: Any]
        guard parent["id"] as? String == itemID, parent["folder"] is [String: Any], parent["remoteItem"] == nil,
              parentReference?["driveId"] == nil || parentReference?["driveId"] as? String == driveID else {
            throw reject("Choose an ordinary parent folder in your own OneDrive. Shared-folder shortcuts are not supported.")
        }
        let body = try JSONSerialization.data(withJSONObject: [
            "name": name, "folder": [String: Any](), "@microsoft.graph.conflictBehavior": "fail"
        ])
        let created: [String: Any]
        do {
            created = try await request("POST", endpoint + "/children", body)
        } catch let failure as OneDriveHTTPFailure where failure.status == 409 {
            throw NativeError(name: "InvalidModificationError", message: "A folder with this name already exists. Choose a different name, or open the existing notebook. Nothing was added to that folder.")
        } catch {
            throw NativeError(name: "NetworkError", message: "OneDrive did not confirm creation of the new folder. Check OneDrive before trying again; it may already exist. Your local notes are kept, and no folder was removed.")
        }
        let reference = created["parentReference"] as? [String: Any]
        guard let createdID = created["id"] as? String, validIdentifier(createdID), createdID != itemID, createdID != driveRootID,
              !browsed.contains(driveID + "!" + createdID),
              created["name"] as? String == name, created["folder"] is [String: Any], created["remoteItem"] == nil,
              reference?["driveId"] as? String == driveID, reference?["id"] as? String == itemID else {
            throw NativeError(name: "DataError", message: "OneDrive returned unexpected details for the new folder. Check OneDrive before trying again. No existing notebook was opened and no folder was removed.")
        }
        return created
    }
}

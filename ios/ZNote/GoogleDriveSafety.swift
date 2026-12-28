import Foundation
import CoreFoundation

/// Validation shared by the native client and the offline Swift regression tests.
enum GoogleDriveSafety {
    static let scope = "https://www.googleapis.com/auth/drive.file"
    static let folderScope = "https://www.googleapis.com/auth/drive"
    static func acceptsScope(_ raw: Any?, folder: Bool) -> Bool {
        // An omitted scope means unchanged. Never upgrade the per-file client
        // on a refresh, even if another grant is present for the same account.
        guard let raw else { return true }
        guard let text = raw as? String else { return false }
        let granted = Set(text.split(separator: " ").map(String.init))
        if folder { return granted.contains(folderScope) && granted.isSubset(of: [scope, folderScope]) }
        return granted == [scope]
    }
    static let fields = "id,name,size,modifiedTime,version,trashed,appProperties"
    static let tag = ["znote": "notebook1"]
    static let maxFile = 100 * 1024 * 1024
    static let maxChunk = 196_608
    static let invalid = NativeError(name: "DataError", message: "Google Drive returned invalid notebook details.")
    static let conflict = NativeError(name: "InvalidModificationError", message: "This Google Drive notebook changed on another device. Sync again before saving.")
    static let invalidInput = NativeError(name: "TypeMismatchError", message: "Invalid Google Drive transfer details.")

    static func authorizationCode(from callback: URL, redirect: String, state: String) throws -> String {
        let rejected = NativeError(name: "NotAllowedError", message: "Google sign-in was declined or expired. Try signing in again.")
        guard callback.baseURL == nil, callback.absoluteString.prefix(while: { $0 != "?" }) == redirect,
              let parts = URLComponents(url: callback, resolvingAgainstBaseURL: false),
              (parts.percentEncodedFragment ?? "").isEmpty, let items = parts.queryItems,
              !items.contains(where: { $0.name == "error" }) else { throw rejected }
        let states = items.filter { $0.name == "state" }
        let codes = items.filter { $0.name == "code" }
        guard !state.isEmpty, states.count == 1, states.first?.value == state, codes.count == 1,
              let code = codes.first?.value, !code.isEmpty, code.utf8.count <= 8192,
              code.utf8.allSatisfy({ (0x21...0x7e).contains($0) }) else { throw rejected }
        return code
    }

    static func identifier(_ value: Any?) throws -> String {
        guard let id = value as? String, (1...256).contains(id.utf8.count),
              id.range(of: "^[A-Za-z0-9_-]+\\z", options: .regularExpression) != nil else { throw invalidInput }
        return id
    }

    static func integer(_ value: Any?) throws -> Int {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              let result = Int(exactly: number.doubleValue), (0...maxFile).contains(result) else { throw invalidInput }
        return result
    }

    static func strongTag(_ raw: String?) -> String? {
        guard let raw, (3...1024).contains(raw.utf8.count), raw.first == "\"", raw.last == "\"",
              raw.utf8.dropFirst().dropLast().allSatisfy({ $0 != 34 && (0x21...0x7e).contains($0) }) else { return nil }
        return raw
    }

    struct Snapshot: Equatable {
        let id: String
        let name: String
        let size: Int
        let modifiedTime: String
        let version: String
        let httpTag: String?

        init(_ row: [String: Any], etag: String? = nil) throws {
            id = try identifier(row["id"])
            guard let name = row["name"] as? String, !name.isEmpty,
                  let rawSize = row["size"] as? String, let size = Int(rawSize), size >= 0,
                  let version = row["version"] as? String, let revision = UInt64(version), revision > 0,
                  String(revision) == version, let modified = row["modifiedTime"] as? String, !modified.isEmpty,
                  let trashed = row["trashed"] as? NSNumber, CFGetTypeID(trashed) == CFBooleanGetTypeID(),
                  !trashed.boolValue, (row["appProperties"] as? [String: Any])?["znote"] as? String == tag["znote"]
            else { throw invalid }
            self.name = name
            self.size = size
            self.version = version
            modifiedTime = modified
            httpTag = strongTag(etag)
        }

        // A Drive version is an opaque JS comparison token, never an HTTP validator.
        var etag: String { httpTag ?? "version-" + version }
        var metadata: [String: Any] {
            ["id": id, "name": name, "size": String(size), "version": version, "modifiedTime": modifiedTime,
             "trashed": false, "appProperties": tag]
        }
        func requireCurrent(_ current: Snapshot) throws {
            guard self == current else { throw conflict }
        }
        func validateRead(status: Int, contentRange: String?, offset: Int, length: Int, count: Int) throws {
            let expected = "bytes \(offset)-\(offset + length - 1)/\(size)"
            guard count == length,
                  (status == 206 && contentRange == expected) || (status == 200 && offset == 0 && length == size)
            else { throw invalid }
        }
    }

    static func creationMetadata(_ name: String) throws -> Data {
        guard !name.isEmpty, name.utf16.count <= 255, name != ".", name != "..",
              name.rangeOfCharacter(from: CharacterSet(charactersIn: "/\\").union(.controlCharacters)) == nil
        else { throw invalidInput }
        return try JSONSerialization.data(withJSONObject: ["name": name, "mimeType": "application/json", "appProperties": tag])
    }

    // The session URL itself grants upload access. Only use the exact Google upload
    // endpoint that initiated this session. Never expose it to JS or persist it.
    static func uploadSession(_ location: String?, forID id: String?) throws -> URL {
        let path = "/upload/drive/v3/files" + (id.map { "/" + $0 } ?? "")
        guard let location, location.utf8.count <= 16_384,
              let parts = URLComponents(string: location), parts.scheme == "https", parts.host == "www.googleapis.com",
              parts.user == nil, parts.password == nil, parts.port == nil, parts.fragment == nil,
              parts.percentEncodedPath == path,
              let items = parts.queryItems, items.contains(where: { $0.name == "upload_id" && !($0.value ?? "").isEmpty }),
              let url = parts.url else { throw invalid }
        return url
    }

    static func resumeOffset(range: String?, sent: Int, size: Int) throws -> Int {
        guard let range else { return 0 }
        let prefix = "bytes=0-"
        guard range.hasPrefix(prefix), let last = Int(range.dropFirst(prefix.count)), last >= 0,
              last < sent, last < size - 1 else { throw invalid }
        return last + 1
    }
}

import Foundation
import CoreFoundation

/// A PC notebook is an ordinary Drive folder. Validate every parent and name
/// before exposing files to the sync engine or accepting a write destination.
enum GoogleFolderSafety {
    static let fields = "id,name,parents,trashed,version,size,mimeType,modifiedTime"
    static let sections = ["pages", "images", "deleted"]
    private static let folderType = "application/vnd.google-apps.folder"
    private static let invalid = GoogleDriveSafety.invalid
    private static let ambiguous = NativeError(name: "DataError", message: "The Google Drive notebook has duplicate or conflicting files. Check the copies on your PC before syncing.")
    private static let wholeSeconds = ISO8601DateFormatter()
    private static let fractionalSeconds: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private static func isLive(_ row: [String: Any]) -> Bool {
        guard let trashed = row["trashed"] as? NSNumber, CFGetTypeID(trashed) == CFBooleanGetTypeID() else { return false }
        return !trashed.boolValue && row["shortcutDetails"] == nil
    }

    static func validateRoot(_ row: [String: Any], id: String) throws {
        guard try GoogleDriveSafety.identifier(row["id"]) == id, isLive(row),
              row["name"] as? String == "Z Note notebook", row["mimeType"] as? String == folderType else {
            throw NativeError(name: "DataError", message: "Choose the original “Z Note notebook” folder in Google Drive.")
        }
    }

    private static func childID(_ row: [String: Any], parent: String) throws -> String {
        let id = try GoogleDriveSafety.identifier(row["id"])
        guard isLive(row), id != parent, row["parents"] as? [String] == [parent] else { throw invalid }
        return id
    }

    static func directories(_ rows: [[String: Any]], parent: String) throws -> [String: String] {
        _ = try GoogleDriveSafety.identifier(parent)
        var result = [String: String]()
        for row in rows {
            guard let name = row["name"] as? String else { throw invalid }
            guard sections.contains(name.lowercased()) else { continue }
            let id = try childID(row, parent: parent)
            guard sections.contains(name), row["mimeType"] as? String == folderType,
                  result[name] == nil, !result.values.contains(id) else { throw ambiguous }
            result[name] = id
        }
        guard result.count == sections.count else {
            throw NativeError(name: "DataError", message: "The Google Drive notebook needs pages, images and deleted folders. Wait for the PC to finish syncing and try again.")
        }
        return result
    }

    static func validName(_ name: String, in section: String) -> Bool {
        guard name.utf8.count <= 255, name.utf8.allSatisfy({ $0 < 128 }) else { return false }
        let lower = name.lowercased()
        switch section {
        case "pages":
            return lower.range(of: #"^[a-z0-9]{4,40}\.json\z"#, options: .regularExpression) != nil
        case "images":
            return lower.range(of: #"^[a-z0-9]{4,40}\.(json|png|jpg|gif|webp|pdf)\z"#, options: .regularExpression) != nil
        case "deleted":
            guard lower.range(of: #"^[pi]_[a-z0-9]{4,40}_[0-9]+\.del\z"#, options: .regularExpression) != nil,
                  let digits = lower.dropLast(4).split(separator: "_").last, let time = UInt64(digits) else { return false }
            return time <= 9_007_199_254_740_991 // Number.MAX_SAFE_INTEGER in sync.js
        default: return false
        }
    }

    static func mime(_ name: String) -> String {
        switch name.lowercased().split(separator: ".").last ?? "" {
        case "json": return "application/json"
        case "jpg": return "image/jpeg"
        case "png": return "image/png"
        case "gif": return "image/gif"
        case "webp": return "image/webp"
        case "pdf": return "application/pdf"
        default: return "application/octet-stream"
        }
    }

    struct Entry: Equatable {
        let id: String
        let name: String
        let parent: String
        let version: String
        let size: Int
        let modifiedTime: String
        let httpTag: String?

        init(_ row: [String: Any], parent: String, section: String, etag: String? = nil) throws {
            self.parent = try GoogleDriveSafety.identifier(parent)
            id = try childID(row, parent: parent)
            // Drive for desktop may label ordinary files as generic binary data.
            // Reject Google-native objects, including shortcuts and folders.
            guard let name = row["name"] as? String, validName(name, in: section),
                  let type = row["mimeType"] as? String, type.contains("/"), type.utf8.allSatisfy({ (0x21...0x7e).contains($0) }),
                  !type.lowercased().hasPrefix("application/vnd.google-apps."),
                  let rawSize = row["size"] as? String, let size = Int(rawSize), String(size) == rawSize,
                  (0...GoogleDriveSafety.maxFile).contains(size), size > 0 || section == "deleted",
                  let version = row["version"] as? String, let revision = UInt64(version),
                  revision > 0, String(revision) == version,
                  let modified = row["modifiedTime"] as? String, modified.utf8.count <= 64 else { throw invalid }
            let format = modified.contains(".") ? fractionalSeconds : wholeSeconds
            guard format.date(from: modified) != nil else { throw invalid }
            self.name = name
            self.version = version
            self.size = size
            modifiedTime = modified
            httpTag = GoogleDriveSafety.strongTag(etag)
        }

        var metadata: [String: Any] {
            ["id": id, "name": name, "version": version, "size": size, "modifiedTime": modifiedTime]
        }
    }

    static func files(_ rows: [[String: Any]], parent: String, section: String) throws -> [String: Entry] {
        _ = try GoogleDriveSafety.identifier(parent)
        guard sections.contains(section) else { throw invalid }
        var result = [String: Entry](), names = Set<String>(), ids = Set<String>()
        for row in rows {
            guard let name = row["name"] as? String else { throw invalid }
            let lower = name.lowercased()
            guard validName(name, in: section) else {
                // Skipping a conflict copy could hide a newer page or photo.
                if section != "deleted" && lower.hasSuffix(".json") { throw ambiguous }
                if section == "deleted" && lower.hasSuffix(".del") { throw ambiguous }
                continue
            }
            let entry = try Entry(row, parent: parent, section: section)
            guard names.insert(lower).inserted, ids.insert(entry.id).inserted else { throw ambiguous }
            result[name] = entry
        }
        return result
    }
}

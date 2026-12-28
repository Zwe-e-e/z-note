import Foundation

private typealias Folder = GoogleFolderSafety
private typealias Row = [String: Any]
private enum Failure: Error { case unexpectedSuccess(UInt), invalidResult(UInt) }
private func check(_ value: Bool, line: UInt = #line) throws {
    if !value { throw Failure.invalidResult(line) }
}
private func rejects<T>(line: UInt = #line, _ operation: () throws -> T) throws {
    do { _ = try operation() }
    catch let error as NativeError {
        try check(!error.message.contains("secret"), line: line)
        return
    }
    throw Failure.unexpectedSuccess(line)
}

@main
private struct GoogleFolderSafetyTests {
    static func main() throws {
        let fileScope = GoogleDriveSafety.scope, fullScope = GoogleDriveSafety.folderScope
        try check(GoogleDriveSafety.acceptsScope(fileScope, folder: false))
        try check(!GoogleDriveSafety.acceptsScope(fullScope, folder: false))
        try check(!GoogleDriveSafety.acceptsScope(fileScope, folder: true))
        try check(GoogleDriveSafety.acceptsScope(fullScope, folder: true))
        try check(GoogleDriveSafety.acceptsScope(fullScope + " " + fileScope, folder: true))
        try check(!GoogleDriveSafety.acceptsScope(fullScope + " other", folder: true))
        let folderType = "application/vnd.google-apps.folder"
        let shortcut = "application/vnd.google-apps.shortcut"
        let document = "application/vnd.google-apps.document"
        let root: Row = ["id": "root", "name": "Z Note notebook", "trashed": false, "mimeType": folderType]
        func changing(_ row: Row, _ key: String, _ value: Any?) -> Row {
            var copy = row
            copy[key] = value
            return copy
        }
        try Folder.validateRoot(root, id: "root")
        try rejects { try Folder.validateRoot(root, id: "other") }
        try rejects { try Folder.validateRoot(changing(root, "id", "../secret"), id: "../secret") }
        for (field, value) in [("name", "Z Note Notebook"), ("mimeType", shortcut), ("mimeType", document),
                               ("trashed", true), ("trashed", 0), ("trashed", nil)] as [(String, Any?)] {
            try rejects { try Folder.validateRoot(changing(root, field, value), id: "root") }
        }

        let directories: [Row] = ["pages", "images", "deleted"].map {
            ["name": $0, "id": "dir-" + $0, "parents": ["root"], "mimeType": folderType, "trashed": false]
        }
        let unrelated: Row = ["name": "desktop.ini"]
        let sections = try Folder.directories(directories + [unrelated], parent: "root")
        try check(sections == ["pages": "dir-pages", "images": "dir-images", "deleted": "dir-deleted"])
        try rejects { try Folder.directories(Array(directories.dropLast()), parent: "root") }
        try rejects { try Folder.directories(directories, parent: "other") }
        for alias in ["pages", "Pages"] {
            let extra = changing(changing(directories[0], "name", alias), "id", "extra")
            try rejects { try Folder.directories(directories + [extra], parent: "root") }
        }
        for (field, value) in [("name", "Pages"), ("mimeType", shortcut), ("mimeType", "application/json"),
                               ("id", "root"), ("id", "dir-images"), ("id", "bad/secret"), ("trashed", true),
                               ("parents", ["root", "secret"]), ("parents", nil)] as [(String, Any?)] {
            var rows = directories
            rows[0] = changing(rows[0], field, value)
            try rejects { try Folder.directories(rows, parent: "root") }
        }

        let formats = ["json": "application/json", "png": "image/png", "jpg": "image/jpeg", "gif": "image/gif",
                       "webp": "image/webp", "pdf": "application/pdf"]
        for (ext, mime) in formats {
            let name = "P4gE." + ext.uppercased()
            try check(Folder.validName(name, in: "images"))
            try check(Folder.validName(name, in: "pages") == (ext == "json"))
            try check(!Folder.validName(name, in: "deleted"))
            try check(Folder.mime(name) == mime)
        }
        try check(Folder.validName(String(repeating: "A", count: 40) + ".json", in: "pages"))
        try check(!Folder.validName("abcd.json", in: "other"))
        for name in ["abc.json", String(repeating: "a", count: 41) + ".json", "abcd.JPEG", "../abcd.json",
                     "dir\\abcd.json", "abcé.json", "ab_d.json", "abcd.json\n", "abcd.jpg.json", "abcd.exe"] {
            try check(!Folder.validName(name, in: "pages") && !Folder.validName(name, in: "images"))
        }
        let tombstone = "p_ab12_123.del"
        try check(Folder.validName(tombstone, in: "deleted") && Folder.mime(tombstone) == "application/octet-stream")
        try check(Folder.validName("I_A123_9007199254740991.DEL", in: "deleted"))
        for name in ["p_abcd_9007199254740992.del", "i_abc_1.del", "b_abcd_123.del", "p_abcd_-1.del", "p_abcd_.del"] {
            try check(!Folder.validName(name, in: "deleted"))
        }

        let page: Row = ["id": "file_id", "parents": ["dir-pages"], "name": "page.json", "trashed": false,
                         "size": "42", "version": "9007199254740993", "modifiedTime": "2026-10-01T00:00:00.123Z",
                         "mimeType": "application/octet-stream", "unknown": "secret"]
        func entry(_ row: Row, _ tag: String? = nil) throws -> Folder.Entry {
            try Folder.Entry(row, parent: "dir-pages", section: "pages", etag: tag)
        }
        let file = try entry(page, "\"tag\"")
        try check(file.id == "file_id" && file.parent == "dir-pages" && file.httpTag == "\"tag\"")
        try check(file.metadata.keys.sorted() == ["id", "modifiedTime", "name", "size", "version"])
        try check(file.metadata["version"] as? String == "9007199254740993" && file.metadata["size"] as? Int == 42)
        try check(try entry(page, "W/\"tag\"").httpTag == nil)
        try check(try entry(page, "\"other\"") != file)
        try check(try entry(changing(page, "modifiedTime", "2026-10-01T00:00:00Z")).size == 42)
        try check(try entry(changing(page, "size", "104857600")).size == GoogleDriveSafety.maxFile)
        for field in ["id", "parents", "name", "size", "version", "modifiedTime", "trashed", "mimeType"] {
            try rejects { try entry(changing(page, field, nil)) }
        }
        for (field, value) in [("id", "dir-pages"), ("id", "../secret"), ("parents", ["other"]),
                               ("parents", ["dir-pages", "other"]), ("parents", "dir-pages"),
                               ("trashed", 0), ("trashed", true), ("name", "page.jpg"), ("mimeType", folderType),
                               ("mimeType", document), ("mimeType", shortcut), ("shortcutDetails", ["targetId": "secret"]),
                               ("size", 42), ("size", "-1"), ("size", "0"), ("size", "104857601"),
                               ("version", 1), ("version", "0"), ("version", "01"), ("version", "1.5"),
                               ("modifiedTime", "secret")] as [(String, Any)] {
            try rejects { try entry(changing(page, field, value)) }
        }
        func list(_ rows: [Row], _ section: String = "pages") throws -> [String: Folder.Entry] {
            try Folder.files(rows, parent: "dir-" + section, section: section)
        }
        try check(try list([page, unrelated]) == ["page.json": entry(page)])
        try check(try list([], "images").isEmpty)
        try rejects { try list([], "other") }
        try rejects { try list([page, changing(page, "name", "second.json")]) }
        for name in ["page.json", "PAGE.JSON", "page (1).json", "page-PC.JSON"] {
            let other = changing(changing(page, "id", "second"), "name", name)
            try rejects { try list([page, other]) }
        }
        let picture = changing(changing(page, "parents", ["dir-images"]), "name", "abcd.png")
        try check(try list([picture, unrelated], "images")["abcd.png"]?.size == 42)
        try rejects { try list([changing(picture, "size", "0")], "images") }
        try rejects { try list([changing(picture, "name", "abcd (1).json")], "images") }
        let deleted = changing(changing(changing(page, "parents", ["dir-deleted"]), "name", tombstone), "size", "0")
        try check(try list([deleted], "deleted")[tombstone]?.size == 0)
        try rejects { try list([changing(deleted, "name", "p_ab12_123 (1).del")], "deleted") }
        print("Google Drive folder safety scenarios passed")
    }
}

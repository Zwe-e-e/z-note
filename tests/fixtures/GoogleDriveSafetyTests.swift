import Foundation

private typealias Drive = GoogleDriveSafety
private enum Failure: Error { case unexpectedSuccess, invalidResult }
private func check(_ value: Bool) throws {
    if !value { throw Failure.invalidResult }
}
private func rejects<T>(_ operation: () throws -> T) throws {
    do { _ = try operation() }
    catch let error as NativeError {
        try check(!error.message.contains("secret"))
        return
    }
    throw Failure.unexpectedSuccess
}

@main
private struct GoogleDriveSafetyTests {
    static func main() throws {
        let redirect = "com.googleusercontent.apps.test:/oauth2redirect"
        let valid = "?state=expected&code=secret%2B%2F%3D"
        func parse(_ address: String) throws -> String {
            try Drive.authorizationCode(from: URL(string: address)!, redirect: redirect, state: "expected")
        }
        try check(try parse(redirect + valid) == "secret+/=")
        for address in [redirect + valid + "&state=expected", redirect + valid + "&code=secret",
                        redirect + valid + "#secret", redirect + valid + "&error=denied",
                        redirect + "?state=wrong&code=secret", redirect + "?code=secret",
                        redirect + "?state=expected&code=%0A", redirect + "?state=expected&error=secret",
                        redirect + "/" + valid, "com.googleusercontent.apps.test://oauth2redirect" + valid] {
            try rejects { try parse(address) }
        }

        try check(try Drive.identifier("abc-123_4") == "abc-123_4")
        for id in ["", "../drive", "abc\n", "a?alt=media", "a%2F", String(repeating: "x", count: 257)] {
            try rejects { try Drive.identifier(id) }
        }
        try check(try Drive.integer(Drive.maxFile) == 104_857_600)
        for number in [true, -1, 1.25, Drive.maxFile + 1, "0"] as [Any] {
            try rejects { try Drive.integer(number) }
        }
        let metadata = try Drive.creationMetadata("Notebook.znote.json")
        let payload = try JSONSerialization.jsonObject(with: metadata) as? [String: Any]
        try check(payload?["appProperties"] as? [String: String] == ["znote": "notebook1"])
        try rejects { try Drive.creationMetadata("bad/name") }
        for tag in ["*", "W/\"abc\"", "\"abc\",\"def\"", "\"abc\r\n\"", "version-42"] {
            try check(Drive.strongTag(tag) == nil)
        }
        let row: [String: Any] = ["id": "test", "name": "a", "trashed": false, "size": "50",
            "appProperties": ["znote": "notebook1", "other": "secret"], "version": "9007199254740993",
            "modifiedTime": "2026-10-01T00:00:00Z", "unknown": "secret"]
        let previous = try Drive.Snapshot(row)
        try check(previous.etag == "version-9007199254740993" && previous.httpTag == nil)
        try check(previous.metadata["unknown"] == nil && previous.metadata["appProperties"] as? [String: String] == Drive.tag)
        let strong = try Drive.Snapshot(row, etag: "\"a\"")
        try check(strong.httpTag == "\"a\"" && strong.etag == "\"a\"")
        try strong.requireCurrent(Drive.Snapshot(row, etag: "\"a\""))
        try rejects { try strong.requireCurrent(Drive.Snapshot(row, etag: "\"b\"")) }
        var newer = row
        newer["version"] = "9007199254740994"
        try rejects { try previous.requireCurrent(Drive.Snapshot(newer)) }
        try rejects { try strong.requireCurrent(Drive.Snapshot(newer, etag: "\"a\"")) }
        let invalid: [String: Any] = ["appProperties": ["znote": "other"], "trashed": true, "size": "-1", "version": "3,4"]
        for (field, value) in invalid {
            var bad = row
            bad[field] = value
            try rejects { try Drive.Snapshot(bad) }
        }
        try previous.validateRead(status: 206, contentRange: "bytes 5-9/50", offset: 5, length: 5, count: 5)
        try previous.validateRead(status: 200, contentRange: nil, offset: 0, length: 50, count: 50)
        try rejects { try previous.validateRead(status: 200, contentRange: nil, offset: 5, length: 5, count: 5) }
        try rejects { try previous.validateRead(status: 206, contentRange: "bytes 5-9/50", offset: 5, length: 5, count: 4) }
        try rejects { try previous.validateRead(status: 206, contentRange: "bytes 5-9/51", offset: 5, length: 5, count: 5) }

        let base = "https://www.googleapis.com/upload/drive/v3/files"
        let query = "?uploadType=resumable&upload_id=secret"
        _ = try Drive.uploadSession(base + query, forID: nil)
        _ = try Drive.uploadSession(base + "/abc" + query, forID: "abc")
        for bad in [base, base + "/other" + query, base + query + "#fragment", base + "?upload_id=",
                    "https://www.googleapis.com.evil.example/upload/drive/v3/files" + query,
                    "https://token@www.googleapis.com/upload/drive/v3/files" + query,
                    "http://www.googleapis.com/upload/drive/v3/files" + query] {
            try rejects { try Drive.uploadSession(bad, forID: nil) }
        }
        try check(try Drive.resumeOffset(range: "bytes=0-14", sent: 20, size: 50) == 15)
        try check(try Drive.resumeOffset(range: nil, sent: 20, size: 50) == 0)
        for bad in ["0-14", "bytes=1-8", "bytes=0-20", "bytes=0--1"] {
            try rejects { try Drive.resumeOffset(range: bad, sent: 20, size: 50) }
        }
        print("Google Drive safety scenarios passed")
    }
}

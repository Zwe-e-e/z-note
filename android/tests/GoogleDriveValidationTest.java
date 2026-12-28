package io.github.zweeee.znote;

import static io.github.zweeee.znote.GoogleDriveProtocol.*;

/** JVM tests for production transfer boundaries without Android, Play services or real accounts. */
public final class GoogleDriveValidationTest {
    private static int checks;
    private static void check(boolean condition, String description) {
        ++checks;
        if (!condition) throw new AssertionError(description);
    }

    public static void main(String[] ignored) {
        final String id = "1A-b_c2";
        final String tag = "\"A_b.c-123\"";
        final String root = "https://www.googleapis.com/upload/drive/v3/files";
        final String query = "?uploadType=resumable&upload_id=xy%2F4";
        check(validSession(root + query, ""), "Create upload URL");
        check(validSession(root + "/" + id + query, id), "Update upload URL");
        check(validSession(root + "?upload_id=token&alt=json", ""), "Session identifier first");
        for (String location : new String[] {
                null, "", root, root + "?upload_id=", root + "?notupload_id=abc",
                root + query + "#fragment", root + "/../files" + query, root + "/other" + query,
                root + query + "\r\nHeader: extra", root.replace("https:", "http:") + query,
                root.replace("www.", "user@www.") + query, root.replace(".com", ".com:8443") + query,
                root.replace(".com", ".com.evil.test") + query, root.replace("www.", "bogus.") + query,
                root.replace("www.googleapis.com", "127.0.0.1") + query,
                root.replace("/upload/", "/other/") + query
        }) check(!validSession(location, ""), "Reject unsafe session URL");
        check(!validSession(root + query, id), "Cannot switch from update to create");
        check(!validSession(root + "/other" + query, id), "Cannot switch target notebook");
        check(validName("My notebook.znote.json") && validName("\u6211\u7684\u8bb0\u5f55.znote.json"), "Notebook names");
        for (String invalid : new String[] { null, "", "  ", ".", "..", "a/b", "a\\b", "a\n", "x".repeat(256) })
            check(!validName(invalid), "Invalid notebook name");
        for (String invalid : new String[] { null, "", "../id", "a/b", "id?query", "a%2fb", "x\n", "x".repeat(257) })
            check(!validId(invalid), "Unsafe Drive ID");
        check(validWrite("", ""), "Create needs no precondition");
        check(!validWrite("", tag), "Create cannot reuse a precondition");
        check(validWrite(id, tag), "Conditional update");
        check(validWrite(id, "version-9876543210123456789"), "Version check preserves large revisions");
        check(!validWrite("../id", tag), "Update must use validated ID");
        for (String invalid : new String[] {
                null, "", "*", "W/\"weak\"", "\"a\",\"b\"", "\"a\"\n", "\"a\r\nInjected: yes\"",
                "version-", "version-1a", "version--1", "version-1\n", "version-123456789012345678901"
        }) check(!validWrite(id, invalid), "Reject invalid update precondition");
        check(tag.equals(revision(tag, "3")), "Prefer a strong ETag");
        check("version-3".equals(revision(null, "3")), "Missing ETag uses file version");
        check("version-4".equals(revision("W/\"weak\"", "4")), "Weak ETag uses file version");
        check(!strongETag("version-3"), "Do not send internal revision as If-Match");
        try { revision(null, ""); throw new AssertionError("Missing revision accepted"); }
        catch (IllegalArgumentException expected) { ++checks; }
        check(inRange(0, CHUNK, MAX_FILE), "First chunk");
        check(inRange(MAX_FILE - 1, 1, MAX_FILE), "End of 100 MiB");
        check(!inRange(0, 1, MAX_FILE + 1), "File too large");
        check(!inRange(0, CHUNK + 1, MAX_FILE), "Chunk too large");
        check(!inRange(0, 0, MAX_FILE), "Empty chunk");
        check(!inRange(-1, 10, 20), "Negative offset");
        check(!inRange(Long.MAX_VALUE, 10, 20), "Offset overflow");
        check(!inRange(11, 10, 20), "Excess bytes");
        check(validDownload(206, "bytes 10-19/20", 10, 10, 20), "Exact byte range");
        check(validDownload(200, null, 0, 20, 20), "One complete body");
        check(!validDownload(200, null, 0, 10, 20), "Reject ignored Range");
        check(!validDownload(206, "bytes 0-9/20", 10, 10, 20), "Reject stale offset");
        check(!validDownload(206, "bytes 10-19/21", 10, 10, 20), "Reject changed total");
        check(!validDownload(302, null, 0, 20, 20), "Reject redirect");
        check(!validDownload(412, null, 0, 20, 20), "Reject precondition failure");
        check(UPLOAD_CHUNK % (256 * 1024) == 0, "Drive resumable chunk alignment");
        System.out.println("Google Drive client validation: " + checks + " checks passed.");
    }
}

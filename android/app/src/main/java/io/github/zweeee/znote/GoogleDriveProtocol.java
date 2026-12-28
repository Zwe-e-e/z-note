package io.github.zweeee.znote;

import java.net.URI;
import java.net.URISyntaxException;

/** Google Drive snapshot transfer limits and validation shared by the native client and JVM tests. */
final class GoogleDriveProtocol {
    static final long MAX_FILE = 100L * 1024 * 1024;
    static final int CHUNK = 196608;
    static final int UPLOAD_CHUNK = 4 * 1024 * 1024;

    private GoogleDriveProtocol() {}

    static boolean validId(String id) {
        return id != null && id.matches("[a-zA-Z0-9_-]{1,256}");
    }

    static boolean validName(String name) {
        return name != null && !name.trim().isEmpty() && name.length() <= 255 &&
                !name.equals(".") && !name.equals("..") && !name.matches("(?s).*[\\\\/\\p{Cntrl}].*");
    }

    static boolean inRange(long offset, long count, long size) {
        return size > 0 && size <= MAX_FILE && count > 0 && count <= CHUNK && offset >= 0 && offset <= size - count;
    }

    static boolean validDownload(int status, String range, long offset, int count, long size) {
        if (!inRange(offset, count, size)) return false;
        if (status == 200) return offset == 0 && count == size;
        return status == 206 && ("bytes " + offset + "-" + (offset + count - 1) + "/" + size).equals(range);
    }

    // Never let the WebView supply arbitrary request headers or wildcard preconditions.
    static boolean strongETag(String tag) {
        return tag != null && tag.matches("\"[!#-~]{1,512}\"");
    }

    static String revision(String etag, String version) {
        if (strongETag(etag)) return etag;
        if (version == null || !version.matches("[0-9]{1,20}")) throw new IllegalArgumentException();
        return "version-" + version;
    }

    static boolean validWrite(String id, String expected) {
        if (id == null || expected == null) return false;
        if (id.isEmpty()) return expected.isEmpty();
        return validId(id) && (strongETag(expected) || expected.matches("version-[0-9]{1,20}"));
    }

    // A resumable upload URL is a short-lived credential. Accept only Google Drive's
    // exact HTTPS upload endpoint, including a session ID, with no credentials or redirects.
    static boolean validSession(String location, String fileId) {
        if (location == null || location.length() > 16384 || fileId == null ||
                (!fileId.isEmpty() && !validId(fileId))) return false;
        try {
            URI uri = new URI(location);
            String query = uri.getRawQuery();
            String path = "/upload/drive/v3/files" + (fileId.isEmpty() ? "" : "/" + fileId);
            boolean session = false;
            if (query != null) for (String param : query.split("&")) {
                if (param.startsWith("upload_id=") && param.length() > "upload_id=".length()) session = true;
            }
            return "https".equals(uri.getScheme()) && "www.googleapis.com".equals(uri.getHost()) &&
                    (uri.getPort() == -1 || uri.getPort() == 443) && uri.getRawUserInfo() == null &&
                    uri.getRawFragment() == null && path.equals(uri.getRawPath()) &&
                    session;
        } catch (URISyntaxException invalid) {
            return false;
        }
    }
}

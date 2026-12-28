package io.github.zweeee.znote;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.SystemClock;
import android.util.Base64;

import com.google.android.gms.auth.api.identity.AuthorizationClient;
import com.google.android.gms.auth.api.identity.AuthorizationRequest;
import com.google.android.gms.auth.api.identity.AuthorizationResult;
import com.google.android.gms.auth.api.identity.ClearTokenRequest;
import com.google.android.gms.auth.api.identity.Identity;
import com.google.android.gms.common.ConnectionResult;
import com.google.android.gms.common.GoogleApiAvailability;
import com.google.android.gms.common.api.Scope;
import com.google.android.gms.tasks.Tasks;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.lang.ref.WeakReference;
import java.net.HttpURLConnection;
import java.net.ProtocolException;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.UUID;
import java.util.concurrent.Executor;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;

import static io.github.zweeee.znote.GoogleDriveProtocol.*;

/** Native-only Google authorization and Drive snapshots. All operations run on the
 * bridge's serial worker except showing the consent sheet and cancelling on close. */
final class GoogleDriveClient {
    private static final String SCOPE = "https://www.googleapis.com/auth/drive.file";
    private static final String API = "https://www.googleapis.com/drive/v3/";
    private static final String UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
    private static final String FIELDS = "id,name,size,modifiedTime,version,trashed,appProperties";
    private static final String QUERY = "trashed = false and appProperties has { key='znote' and value='notebook1' }";
    private static final String JSON = "application/json";
    private static final String SIGN_IN = "Sign in to Google Drive again to continue.";
    private static final String AUTH_FAILED = "Google Drive sign-in failed. Check Google Play services, your connection and Drive access.";
    private static final String CACHE_PREFIX = "znote-google-" + UUID.randomUUID() + "-";
    private static final int FIRST_REQUEST = 12000;

    static final class Failure extends Exception {
        final String code;
        Failure(String code, String message) { super(message); this.code = code; }
    }

    private static Failure changed() {
        return new Failure("InvalidModificationError", "This Google Drive notebook changed. Sync again before uploading.");
    }

    private static final class Write {
        final String key = UUID.randomUUID().toString();
        String name, id, expected;
        File file;
        long size, received;
    }

    private final WeakReference<Activity> activity;
    private final Context context;
    private final Executor worker;
    private final SharedPreferences prefs;
    private final File cache;
    private final AuthorizationClient authorization;
    private volatile boolean closed;
    private volatile HttpURLConnection active;
    private volatile int pending;
    private int requestCode = FIRST_REQUEST;
    private String account, token = "", authError = "";
    private long renewAfter;
    private JSONObject observed;
    private volatile Write write;

    GoogleDriveClient(Activity owner, Executor serial) {
        activity = new WeakReference<>(owner);
        context = owner.getApplicationContext();
        authorization = Identity.getAuthorizationClient(context);
        prefs = context.getSharedPreferences("znote_google", Context.MODE_PRIVATE);
        account = prefs.getString("account", "");
        worker = task -> {
            if (closed) return;
            try { serial.execute(() -> { if (!closed) task.run(); }); }
            catch (RejectedExecutionException ignored) { /* Activity closed. */ }
        };
        cache = context.getCacheDir();
        worker.execute(() -> {
            File[] stale = cache.listFiles((dir, name) -> name.startsWith("znote-google-")
                    && name.endsWith(".tmp") && !name.startsWith(CACHE_PREFIX));
            if (stale != null) for (File file : stale) if (file.isFile()) file.delete();
        });
    }

    JSONObject call(String method, JSONObject args) throws Failure {
        try {
            if (closed) throw new Failure("AbortError", "The Google Drive window closed.");
            switch (method) {
                case "google.status":
                    return new JSONObject().put("connected", !account.isEmpty() && pending == 0)
                            .put("authPending", pending != 0).put("error", authError);
                case "google.signIn":
                    signIn();
                    return new JSONObject().put("pending", true);
                case "google.cancelSignIn":
                    pending = 0;
                    authError = "";
                    return new JSONObject();
                case "google.signOut":
                    disconnect("");
                    return new JSONObject();
                case "google.writeAbort":
                    if (write != null && write.key.equals(args.optString("writeId"))) discardWrite();
                    return new JSONObject();
            }
            if (account.isEmpty() || pending != 0) throw new Failure("NotAllowedError", SIGN_IN);
            switch (method) {
                case "google.list": return list(args.optString("pageToken", ""));
                case "google.stat": return stat(args.getString("id"));
                case "google.read": return read(args);
                case "google.writeBegin": return begin(args);
                case "google.writeChunk": return append(args);
                case "google.writeCommit": return commit(args);
                default: throw new Failure("NotSupportedError", "Unknown Google Drive operation.");
            }
        } catch (Failure safe) {
            throw safe;
        } catch (IOException network) {
            // Never relay exceptions, service responses, headers, OAuth data or session URLs.
            throw new Failure("NetworkError", "Google Drive could not complete the transfer. Check Drive before trying again.");
        } catch (Exception invalid) {
            throw new Failure("OperationError", "Google Drive could not complete this operation. Try syncing again.");
        }
    }

    private static AuthorizationRequest request(boolean interactive) {
        AuthorizationRequest.Builder builder = AuthorizationRequest.builder()
                .setRequestedScopes(Collections.singletonList(new Scope(SCOPE)))
                .setOptOutIncludingGrantedScopes(true);
        if (interactive) builder.setPrompt(AuthorizationRequest.Prompt.SELECT_ACCOUNT);
        return builder.build();
    }

    private void signIn() {
        if (pending != 0) return;
        disconnect("");
        if (GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context) != ConnectionResult.SUCCESS) {
            authError = "Install or update Google Play services to use Google Drive.";
            return;
        }
        if (requestCode >= 65000) requestCode = FIRST_REQUEST;
        int ticket = ++requestCode;
        pending = ticket;
        try {
            authorization.authorize(request(true)).addOnCompleteListener(worker, task -> {
                if (pending != ticket) return;
                if (!task.isSuccessful()) { failAuth(ticket, AUTH_FAILED); return; }
                AuthorizationResult result = task.getResult();
                if (!result.hasResolution()) { completeAuth(ticket, result); return; }
                PendingIntent resolution = result.getPendingIntent();
                Activity owner = activity.get();
                if (owner == null || resolution == null) { failAuth(ticket, AUTH_FAILED); return; }
                owner.runOnUiThread(() -> {
                    if (closed || pending != ticket) return;
                    try {
                        owner.startIntentSenderForResult(resolution.getIntentSender(), ticket, null, 0, 0, 0);
                    } catch (Exception ignored) { worker.execute(() -> failAuth(ticket, AUTH_FAILED)); }
                });
            });
        } catch (Exception ignored) { failAuth(ticket, AUTH_FAILED); }
    }

    void acceptResult(int ticket, int result, Intent intent) {
        if (ticket == 0 || pending != ticket) return;
        worker.execute(() -> {
            if (pending != ticket) return;
            if (result != Activity.RESULT_OK || intent == null) {
                failAuth(ticket, "Google Drive sign-in cancelled.");
                return;
            }
            try { completeAuth(ticket, authorization.getAuthorizationResultFromIntent(intent)); }
            catch (Exception ignored) { failAuth(ticket, AUTH_FAILED); }
        });
    }

    private void failAuth(int ticket, String message) {
        if (pending == ticket) { pending = 0; authError = message; }
    }

    private void completeAuth(int ticket, AuthorizationResult result) {
        if (closed || ticket != pending) return;
        try {
            String access = checkedToken(result);
            String selected = accountFor(access);
            if (closed || ticket != pending) return;
            // Persist only an opaque Drive permission ID to prevent switching accounts
            // during silent renewal. Google Play services owns the credential cache.
            if (!prefs.edit().putString("account", selected).commit()) throw new IOException();
            account = selected;
            remember(access);
            pending = 0;
        } catch (Exception ignored) { failAuth(ticket, AUTH_FAILED); }
    }

    private static String checkedToken(AuthorizationResult result) throws Failure {
        String value = result.getAccessToken();
        if (result.hasResolution() || value == null || value.isEmpty() || !result.getGrantedScopes().contains(SCOPE))
            throw new Failure("NotAllowedError", SIGN_IN);
        return value;
    }

    private void remember(String value) {
        token = value;
        renewAfter = SystemClock.elapsedRealtime() + TimeUnit.MINUTES.toMillis(45);
    }

    private String accessToken() throws Exception {
        if (!token.isEmpty() && SystemClock.elapsedRealtime() < renewAfter) return token;
        // A foreground sync may silently renew. Only a deliberate sign-in can launch UI.
        AuthorizationResult result;
        try { result = Tasks.await(authorization.authorize(request(false)), 30, TimeUnit.SECONDS); }
        catch (Exception unavailable) { throw new Failure("NetworkError", "Check your connection and Google Play services, then sync again."); }
        try {
            String value = checkedToken(result);
            if (!account.equals(accountFor(value))) throw new Failure("NotAllowedError", SIGN_IN);
            remember(value);
            return value;
        } catch (Failure invalid) {
            if ("NotAllowedError".equals(invalid.code)) disconnect(SIGN_IN);
            throw invalid;
        }
    }

    private void disconnect(String error) {
        pending = 0;
        observed = null;
        discardWrite();
        account = "";
        authError = error;
        prefs.edit().remove("account").apply();
        String old = token;
        token = "";
        if (!old.isEmpty()) {
            try { authorization.clearToken(ClearTokenRequest.builder().setToken(old).build()); }
            catch (Exception ignored) { /* Local access has already been removed. */ }
        }
    }

    private String accountFor(String access) throws Exception {
        HttpURLConnection c = open(API + "about?fields=user(permissionId)", "GET", access, "");
        try {
            String selected = metadata(c).getJSONObject("user").getString("permissionId");
            if (!validId(selected)) throw new Failure("NotAllowedError", SIGN_IN);
            return selected;
        } finally { release(c); }
    }

    private HttpURLConnection open(String endpoint, String method, String access, String expected) throws Exception {
        // All endpoints are built below from constants and checked IDs, or a validated session URI.
        HttpURLConnection c = (HttpURLConnection) new URL(endpoint).openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(45000);
        c.setInstanceFollowRedirects(false);
        c.setUseCaches(false);
        try { c.setRequestMethod(method); }
        catch (ProtocolException unsupported) {
            if (!"PATCH".equals(method)) throw unsupported;
            // Google Drive's documented PATCH alternative on older HTTP implementations.
            c.setRequestMethod("POST");
            c.setRequestProperty("X-HTTP-Method-Override", "PATCH");
        }
        c.setRequestProperty("Authorization", "Bearer " + access);
        c.setRequestProperty("Accept-Encoding", "identity");
        if (strongETag(expected)) c.setRequestProperty("If-Match", expected);
        active = c;
        if (closed) { c.disconnect(); throw new IOException(); }
        return c;
    }

    private void release(HttpURLConnection connection) {
        active = null;
        connection.disconnect();
    }

    private int response(HttpURLConnection c) throws Exception {
        int code = c.getResponseCode();
        if (code == 401) { disconnect(SIGN_IN); throw new Failure("NotAllowedError", SIGN_IN); }
        if (code == 403) throw new Failure("NotAllowedError", "Google Drive denied access. Check your account, permissions and storage.");
        if (code == 404) throw new Failure("NotFoundError", "This Google Drive notebook is unavailable.");
        if (code == 409 || code == 412 || code == 416) throw changed();
        return code;
    }

    private JSONObject metadata(HttpURLConnection c) throws Exception {
        int code = response(c);
        if (code != 200 && code != 201) throw new IOException();
        try (InputStream in = c.getInputStream(); ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int count;
            while ((count = in.read(buffer)) != -1) {
                if (bytes.size() + count > 1024 * 1024) throw new IOException();
                bytes.write(buffer, 0, count);
            }
            return new JSONObject(bytes.toString("UTF-8"));
        }
    }

    private JSONObject list(String pageToken) throws Exception {
        if (pageToken.length() > 8192) throw new IllegalArgumentException();
        String query = API + "files?spaces=drive&pageSize=100&fields=nextPageToken,incompleteSearch,files(" +
                FIELDS + ")&q=" + URLEncoder.encode(QUERY, "UTF-8");
        if (!pageToken.isEmpty()) query += "&pageToken=" + URLEncoder.encode(pageToken, "UTF-8");
        HttpURLConnection c = open(query, "GET", accessToken(), "");
        try {
            JSONObject page = metadata(c);
            JSONArray files = page.getJSONArray("files");
            for (int i = 0; i < files.length(); ++i) requireNotebook(files.getJSONObject(i), "");
            return page;
        } finally { release(c); }
    }

    private static void requireNotebook(JSONObject file, String expectedId) throws Exception {
        String id = file.getString("id");
        JSONObject props = file.optJSONObject("appProperties");
        if (!validId(id) || (!expectedId.isEmpty() && !id.equals(expectedId)) ||
                props == null || !"notebook1".equals(props.optString("znote")) || file.optBoolean("trashed"))
            throw new Failure("NotFoundError", "Choose an available Z Note notebook in Google Drive.");
    }

    private JSONObject stat(String id) throws Exception {
        if (!validId(id)) throw new IllegalArgumentException();
        observed = null;
        HttpURLConnection c = open(API + "files/" + id + "?fields=" + FIELDS, "GET", accessToken(), "");
        try {
            JSONObject file = metadata(c);
            requireNotebook(file, id);
            file.put("etag", revision(c.getHeaderField("ETag"), file.getString("version")));
            observed = file;
            return file;
        } finally { release(c); }
    }

    private void requireObserved(String id, String expected) throws Exception {
        if (observed == null || !observed.getString("id").equals(id) ||
                !observed.getString("etag").equals(expected)) throw changed();
    }

    private JSONObject read(JSONObject args) throws Exception {
        String id = args.getString("id"), expected = args.getString("etag");
        requireObserved(id, expected);
        long size = observed.getLong("size"), offset = args.getLong("offset"), length = args.getLong("length");
        if (!inRange(offset, length, size)) throw changed();
        HttpURLConnection c = open(API + "files/" + id + "?alt=media", "GET", accessToken(), expected);
        try {
            c.setRequestProperty("Range", "bytes=" + offset + "-" + (offset + length - 1));
            if (!validDownload(response(c), c.getHeaderField("Content-Range"), offset, (int)length, size))
                throw changed();
            try (InputStream in = c.getInputStream()) {
                byte[] part = new byte[(int) length];
                int count = 0;
                while (count < part.length) {
                    int read = in.read(part, count, part.length - count);
                    if (read <= 0) throw changed();
                    count += read;
                }
                if (in.read() != -1) throw changed();
                return new JSONObject().put("base64", Base64.encodeToString(part, Base64.NO_WRAP));
            }
        } finally { release(c); }
    }

    private JSONObject begin(JSONObject args) throws Exception {
        if (write != null) throw new Failure("InvalidStateError", "Finish the current Google Drive transfer first.");
        Write item = new Write();
        item.name = args.getString("name");
        item.id = args.optString("id", "");
        item.expected = args.optString("etag", "");
        item.size = args.getLong("size");
        if (!validWrite(item.id, item.expected) || !validName(item.name)) throw new IllegalArgumentException();
        if (!item.id.isEmpty()) requireObserved(item.id, item.expected);
        if (item.size <= 0 || item.size > MAX_FILE)
            throw new Failure("QuotaExceededError", "Choose a Google Drive notebook up to 100 MB.");
        item.file = File.createTempFile(CACHE_PREFIX, ".tmp", cache);
        write = item;
        if (closed) { discardWrite(); throw new IOException(); }
        return new JSONObject().put("writeId", item.key);
    }

    private Write session(JSONObject args) throws Exception {
        Write item = write;
        if (item == null || !item.key.equals(args.getString("writeId")))
            throw new Failure("InvalidStateError", "This Google Drive transfer expired.");
        return item;
    }

    private JSONObject append(JSONObject args) throws Exception {
        Write item = session(args);
        byte[] bytes = Base64.decode(args.getString("base64"), Base64.NO_WRAP);
        if (args.getLong("offset") != item.received || !inRange(item.received, bytes.length, item.size))
            throw new Failure("InvalidStateError", "Google Drive data arrived out of order.");
        try (FileOutputStream out = new FileOutputStream(item.file, true)) { out.write(bytes); }
        item.received += bytes.length;
        return new JSONObject().put("written", item.received);
    }

    private void recheck(Write item) throws Exception {
        if (item.id.isEmpty()) return;
        // Some v3 responses return only version. In that case the comparison is
        // optimistic, not atomic. Never send a synthetic version as an HTTP ETag.
        stat(item.id);
        requireObserved(item.id, item.expected);
    }

    private JSONObject commit(JSONObject args) throws Exception {
        Write item = session(args);
        try {
            if (item.received != item.size || item.file.length() != item.size)
                throw new Failure("InvalidStateError", "The Google Drive transfer is incomplete.");
            recheck(item);
            JSONObject result = item.size > 5_000_000 ? resumable(item) : direct(item);
            requireNotebook(result, item.id);
            if (result.getLong("size") != item.size) throw changed();
            observed = result;
            return result;
        } finally { discardWrite(); }
    }

    private static String createMetadata(Write item) throws Exception {
        return new JSONObject().put("name", item.name).put("mimeType", JSON)
                .put("appProperties", new JSONObject().put("znote", "notebook1")).toString();
    }

    private static JSONObject uploaded(HttpURLConnection c, JSONObject file) throws Exception {
        return file.put("etag", revision(c.getHeaderField("ETag"), file.getString("version")));
    }

    private JSONObject direct(Write item) throws Exception {
        boolean create = item.id.isEmpty();
        String url = UPLOAD + (create ? "?uploadType=multipart" : "/" + item.id + "?uploadType=media") + "&fields=" + FIELDS;
        String boundary = "znote-" + UUID.randomUUID();
        byte[] head = (create ? "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" +
                createMetadata(item) + "\r\n--" + boundary + "\r\nContent-Type: application/json\r\n\r\n" : "")
                .getBytes(StandardCharsets.UTF_8);
        byte[] tail = (create ? "\r\n--" + boundary + "--\r\n" : "").getBytes(StandardCharsets.UTF_8);
        HttpURLConnection c = open(url, create ? "POST" : "PATCH", accessToken(), item.expected);
        try {
            c.setRequestProperty("Content-Type", create ? "multipart/related; boundary=" + boundary : JSON);
            c.setDoOutput(true);
            c.setFixedLengthStreamingMode(head.length + item.size + tail.length);
            try (OutputStream out = c.getOutputStream()) {
                out.write(head);
                stream(item, out, 0, item.size);
                out.write(tail);
            }
            return uploaded(c, metadata(c));
        } finally { release(c); }
    }

    private JSONObject resumable(Write item) throws Exception {
        boolean create = item.id.isEmpty();
        String url = UPLOAD + (create ? "" : "/" + item.id) + "?uploadType=resumable&fields=" + FIELDS;
        HttpURLConnection init = open(url, create ? "POST" : "PATCH", accessToken(), item.expected);
        String location;
        try {
            byte[] info = (create ? createMetadata(item) : "{}").getBytes(StandardCharsets.UTF_8);
            init.setRequestProperty("Content-Type", JSON + "; charset=UTF-8");
            init.setRequestProperty("X-Upload-Content-Type", JSON);
            init.setRequestProperty("X-Upload-Content-Length", Long.toString(item.size));
            init.setDoOutput(true);
            init.setFixedLengthStreamingMode(info.length);
            try (OutputStream out = init.getOutputStream()) { out.write(info); }
            if (response(init) != 200) throw new IOException();
            location = init.getHeaderField("Location");
            if (!validSession(location, item.id)) throw new Failure("SecurityError", "Google Drive returned an unexpected upload address.");
        } finally { release(init); }

        for (long offset = 0; offset < item.size; offset += UPLOAD_CHUNK) {
            long count = Math.min(UPLOAD_CHUNK, item.size - offset);
            long last = offset + count - 1;
            boolean finalChunk = last == item.size - 1;
            if (finalChunk) recheck(item);
            HttpURLConnection part = open(location, "PUT", accessToken(), item.expected);
            try {
                part.setRequestProperty("Content-Type", JSON);
                part.setRequestProperty("Content-Range", "bytes " + offset + "-" + last + "/" + item.size);
                part.setDoOutput(true);
                part.setFixedLengthStreamingMode(count);
                try (OutputStream out = part.getOutputStream()) { stream(item, out, offset, count); }
                if (finalChunk) return uploaded(part, metadata(part));
                // Abort on ambiguous progress. Never replay a possibly committed write.
                if (response(part) != 308 || !("bytes=0-" + last).equals(part.getHeaderField("Range"))) throw new IOException();
            } finally { release(part); }
        }
        throw new IOException();
    }

    private void stream(Write item, OutputStream out, long offset, long count) throws Exception {
        try (RandomAccessFile in = new RandomAccessFile(item.file, "r")) {
            in.seek(offset);
            byte[] buffer = new byte[65536];
            while (count > 0) {
                if (closed) throw new IOException();
                int length = (int)Math.min(buffer.length, count);
                in.readFully(buffer, 0, length);
                out.write(buffer, 0, length);
                count -= length;
            }
        }
    }

    private void discardWrite() {
        Write item = write;
        write = null;
        if (item != null) item.file.delete();
    }

    void close() {
        closed = true;
        pending = 0;
        HttpURLConnection running = active;
        if (running != null) running.disconnect();
        discardWrite();
    }
}

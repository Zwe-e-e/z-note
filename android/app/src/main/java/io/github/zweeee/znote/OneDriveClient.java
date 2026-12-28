package io.github.zweeee.znote;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Native-only OneDrive access. Tokens and preauthenticated URLs never cross the web bridge.
 * All call() invocations must run on a background executor, not the Android main thread.
 */
public final class OneDriveClient {
    public static final String REDIRECT_URI = "io.github.zweeee.znote://auth";
    private static final String GRAPH = "https://graph.microsoft.com/v1.0";
    private static final String AUTHORITY = "https://login.microsoftonline.com/common/oauth2/v2.0/";
    private static final String SCOPE = "offline_access Files.ReadWrite";
    private static final String KEY_ALIAS = "znote.onedrive.tokens.v1";
    private static final int CHUNK = 196608;
    private static final long MAX_FILE = 100L * 1024 * 1024;
    private static final long MAX_CACHE = 200L * 1024 * 1024;
    private static final long AUTH_LIFETIME = 15L * 60 * 1000;
    private static final String FIELDS = "id,name,size,eTag,lastModifiedDateTime,file,folder,parentReference,remoteItem";
    private static final Object ACCOUNT_LOCK = new Object();
    private static final AtomicLong INSTANCE_EPOCH = new AtomicLong();
    private static final String PROCESS_CACHE_PREFIX = "onedrive-transfer-" + UUID.randomUUID() + "-";

    public static final class ClientException extends Exception {
        public final String code;
        public ClientException(String code, String message) { super(message); this.code = code; }
    }
    private static final class HttpFailure extends IOException {
        final int status;
        HttpFailure(int status) { super("HTTP " + status); this.status = status; }
    }
    private static final class ReadSnapshot {
        File file; String etag; long modified, used;
    }
    private static final class WriteSession {
        File file; String treeId, expected, itemId, name, mime;
        JSONArray path; long size, received, created;
        boolean uncertain;
    }

    private final WeakReference<Activity> activity;
    private final long instanceEpoch;
    private final SharedPreferences prefs;
    private final File cacheDir;
    private final ExecutorService authExecutor = Executors.newSingleThreadExecutor();
    private final SecureRandom random = new SecureRandom();
    private final Map<String, JSONObject> roots = new LinkedHashMap<>();
    private final Map<String, JSONObject> browsed = new HashMap<>();
    private final Map<String, String> observed = new HashMap<>();
    private final Map<String, Set<String>> listedDirectories = new HashMap<>();
    private final Map<String, ReadSnapshot> reads = new LinkedHashMap<>();
    private final Map<String, WriteSession> writes = new HashMap<>();
    private String clientId = "", accessToken = "", authError = "", accountLabel = "OneDrive";
    private String currentDriveId = "", currentRootId = "";
    private long accessExpires;
    private boolean exchanging;
    private boolean credentialStorageFailed;
    private volatile boolean closed;
    private volatile HttpURLConnection activeConnection;

    public OneDriveClient(Activity activity) {
        this.activity = new WeakReference<>(activity);
        instanceEpoch = INSTANCE_EPOCH.incrementAndGet();
        prefs = activity.getSharedPreferences("znote_onedrive", Context.MODE_PRIVATE);
        // Separate Activity instances cannot delete or reuse each other's in-flight transfers.
        File cacheRoot = activity.getCacheDir();
        cacheDir = new File(cacheRoot, PROCESS_CACHE_PREFIX + UUID.randomUUID());
        if (!cacheDir.isDirectory()) cacheDir.mkdirs();
        Thread oldCacheCleanup = new Thread(() -> {
            File[] previous = cacheRoot.listFiles();
            if (previous != null) for (File folder : previous) {
                if (folder.isDirectory() && folder.getName().startsWith("onedrive-transfer-") && !folder.getName().startsWith(PROCESS_CACHE_PREFIX)) clearTransferFiles(folder);
            }
        }, "ZNote-OneDrive-old-cache");
        oldCacheCleanup.setDaemon(true); oldCacheCleanup.start();
        int resource = activity.getResources().getIdentifier("onedrive_client_id", "string", activity.getPackageName());
        String builtIn = resource == 0 ? "" : activity.getString(resource).trim();
        synchronized (ACCOUNT_LOCK) {
        clientId = prefs.getString("client_id", builtIn);
        accountLabel = prefs.getString("account_label", "OneDrive");
        currentDriveId = prefs.getString("drive_id", "");
        currentRootId = prefs.getString("drive_root_id", "");
        try {
            JSONObject saved = new JSONObject(prefs.getString("roots", "{}"));
            JSONArray names = saved.names();
            if (names != null) for (int i = 0; i < names.length(); i++) {
                String key = names.getString(i);
                roots.put(key, saved.getJSONObject(key));
            }
        } catch (Exception ignored) { roots.clear(); }
        }
    }

    /** Nonblocking lifecycle invalidation. No OAuth callback may reuse this Activity's session. */
    public void close() {
        if (closed) return;
        closed = true;
        INSTANCE_EPOCH.compareAndSet(instanceEpoch, instanceEpoch + 1);
        authExecutor.shutdownNow();
        Thread cleanup = new Thread(() -> {
            HttpURLConnection connection = activeConnection;
            if (connection != null) connection.disconnect();
            synchronized (OneDriveClient.this) {
                clearTransfers();
                clearTransferFiles(cacheDir);
            }
        }, "ZNote-OneDrive-close");
        cleanup.setDaemon(true); cleanup.start();
    }
    private boolean active() { return !closed && INSTANCE_EPOCH.get() == instanceEpoch; }
    private void requireActive() throws ClientException { if (!active()) throw failure("AbortError", "This Android window has closed. Reopen Z Note to continue."); }

    public synchronized JSONObject call(String method, JSONObject args) throws Exception {
        requireActive();
        if (args == null) args = new JSONObject();
        pruneTransfers();
        try {
            switch (method) {
                case "drive.status": return status();
                case "drive.configure": return configure(args);
                case "drive.signIn": return signIn();
                case "drive.cancelSignIn": clearPending(); authError = ""; return status();
                case "drive.signOut": signOut(); return status();
                case "drive.list": return list(args);
                case "drive.select": return select(args);
                case "drive.createNotebook": return createNotebook(args);
                case "drive.stat": return stat(args);
                case "drive.mkdir": return mkdir(args);
                case "drive.read": return read(args);
                case "drive.writeBegin": return writeBegin(args);
                case "drive.writeChunk": return writeChunk(args);
                case "drive.writeCommit": return writeCommit(args);
                case "drive.writeAbort": abort(args.getString("writeId")); return new JSONObject().put("aborted", true);
                case "drive.remove": return remove(args);
                default: throw failure("NotSupportedError", "This OneDrive operation is not supported.");
            }
        } catch (ClientException e) { throw e; }
        catch (HttpFailure e) { throw httpError(e.status); }
        catch (IOException e) { throw failure("NetworkError", "OneDrive could not be reached. Your local notes are kept. Check the connection and sync again."); }
        catch (Exception e) { throw failure("OperationError", "OneDrive could not finish this operation. Your local notes are kept. Sign in again or retry syncing."); }
    }

    private JSONObject status() throws Exception {
        long started = prefs.getLong("auth_started", 0);
        boolean pending = started > 0 && System.currentTimeMillis() - started < AUTH_LIFETIME;
        if (started > 0 && !pending && !exchanging) { clearPending(); authError = "Sign-in expired. Tap Sign in and try again."; }
        JSONObject result = new JSONObject().put("configured", validClientId(clientId))
                .put("clientId", clientId).put("connected", !credentialStorageFailed && !pending && !exchanging && (!accessToken.isEmpty() || prefs.contains("refresh")))
                .put("authPending", pending || exchanging).put("error", authError).put("accountLabel", accountLabel);
        String selected = prefs.getString("selected_root", "");
        if (roots.containsKey(selected)) result.put("selectedRoot", rootHandle(selected));
        return result;
    }

    private JSONObject configure(JSONObject args) throws Exception {
        String value = args.optString("clientId", "").trim();
        if (!validClientId(value)) throw failure("TypeMismatchError", "Enter the Application (client) ID from your Microsoft app registration.");
        if (!value.equalsIgnoreCase(clientId)) {
            signOut();
            synchronized (ACCOUNT_LOCK) {
                requireActive();
                if (!prefs.edit().putString("client_id", value).commit()) throw new IOException("Configuration storage failed");
                clientId = value;
            }
        }
        return status();
    }

    private JSONObject signIn() throws Exception {
        if (!validClientId(clientId)) throw failure("InvalidStateError", "Set up the Microsoft Application (client) ID first.");
        if (exchanging) throw failure("InvalidStateError", "Sign-in is finishing. Please wait.");
        String state = randomText(32), verifier = randomText(64);
        String challenge = Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII)), Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
        JSONObject pending = new JSONObject().put("state", state).put("verifier", verifier).put("clientId", clientId);
        String encryptedPending = encrypt(pending.toString());
        synchronized (ACCOUNT_LOCK) {
            requireActive();
            if (!prefs.edit().putString("auth_pending", encryptedPending).putLong("auth_started", System.currentTimeMillis()).commit()) throw new IOException("Sign-in storage failed");
        }
        authError = "";
        Uri uri = Uri.parse(AUTHORITY + "authorize").buildUpon()
                .appendQueryParameter("client_id", clientId).appendQueryParameter("response_type", "code")
                .appendQueryParameter("redirect_uri", REDIRECT_URI).appendQueryParameter("response_mode", "query")
                .appendQueryParameter("scope", SCOPE).appendQueryParameter("state", state)
                .appendQueryParameter("code_challenge", challenge).appendQueryParameter("code_challenge_method", "S256")
                .appendQueryParameter("prompt", "select_account").build();
        Activity host = activity.get();
        if (host == null || host.isFinishing()) throw failure("AbortError", "Reopen Z Note before signing in.");
        host.runOnUiThread(() -> {
            if (!active()) return;
            try { host.startActivity(new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)); }
            catch (Exception ignored) { synchronized (OneDriveClient.this) { clearPending(); authError = "No browser could open Microsoft sign-in."; } }
        });
        return new JSONObject().put("pending", true);
    }

    /** Safe to call from onCreate/onNewIntent on the UI thread; exchange is asynchronous. */
    public boolean acceptRedirect(Uri uri) {
        if (!active()) return false;
        if (uri == null || !"io.github.zweeee.znote".equals(uri.getScheme()) || !"auth".equals(uri.getHost())
                || uri.getPort() != -1 || (uri.getPath() != null && !uri.getPath().isEmpty()) || uri.getFragment() != null) return false;
        try { authExecutor.execute(() -> { synchronized (OneDriveClient.this) { if (active()) finishSignIn(uri); } }); }
        catch (java.util.concurrent.RejectedExecutionException ignored) { return false; }
        return true;
    }

    private void finishSignIn(Uri uri) {
        try {
            requireActive();
            String stored = prefs.getString("auth_pending", "");
            long started = prefs.getLong("auth_started", 0);
            if (stored.isEmpty() || started == 0 || System.currentTimeMillis() - started >= AUTH_LIFETIME) {
                authError = "Sign-in expired. Tap Sign in and try again."; clearPending(); return;
            }
            JSONObject pending = new JSONObject(decrypt(stored));
            String state = uri.getQueryParameter("state");
            if (state == null || !MessageDigest.isEqual(state.getBytes(StandardCharsets.UTF_8), pending.getString("state").getBytes(StandardCharsets.UTF_8))) {
                // An unsolicited callback must not cancel the real sign-in that is still in progress.
                authError = "An unrelated sign-in response was ignored. Finish sign-in in the browser."; return;
            }
            if (!clientId.equals(pending.getString("clientId"))) { clearPending(); return; }
            String code = uri.getQueryParameter("code");
            clearPending(); exchanging = true;
            if (uri.getQueryParameter("error") != null || code == null || code.isEmpty()) {
                authError = "Microsoft sign-in was cancelled or not allowed. Your local notes are unchanged."; return;
            }
            JSONObject token = tokenRequest("grant_type=authorization_code&client_id=" + form(clientId)
                    + "&code=" + form(code) + "&redirect_uri=" + form(REDIRECT_URI)
                    + "&code_verifier=" + form(pending.getString("verifier")) + "&scope=" + form(SCOPE));
            replaceAccount(token);
            ensureDrive(); authError = "";
        } catch (Exception ignored) {
            authError = "Microsoft sign-in could not finish. Check the app registration, network and organization permissions, then try again.";
        } finally { exchanging = false; }
    }

    private void clearPending() {
        synchronized (ACCOUNT_LOCK) {
            if (active()) prefs.edit().remove("auth_pending").remove("auth_started").commit();
        }
    }

    private void signOut() throws Exception {
        synchronized (ACCOUNT_LOCK) {
            requireActive();
            if (!prefs.edit().remove("auth_pending").remove("auth_started").remove("refresh").remove("roots").remove("selected_root")
                    .remove("drive_id").remove("drive_root_id").remove("account_label").commit()) {
                credentialStorageFailed = true; clearAccountMemory(); throw new IOException("Sign-out storage failed");
            }
        }
        credentialStorageFailed = false; authError = ""; clearAccountMemory();
    }
    private void clearAccountMemory() {
        accessToken = ""; accessExpires = 0;
        currentDriveId = currentRootId = ""; accountLabel = "OneDrive";
        roots.clear(); browsed.clear(); observed.clear(); listedDirectories.clear(); clearTransfers();
    }

    private void replaceAccount(JSONObject token) throws Exception {
        String access = checkedAccessToken(token), refresh = token.optString("refresh_token", "");
        if (refresh.isEmpty()) throw new IOException("Missing offline session");
        String encrypted = encrypt(refresh);
        synchronized (ACCOUNT_LOCK) {
            requireActive();
            // One checked disk transaction: process death can never bind a new
            // account's refresh token to the preceding account's folder grants.
            if (!prefs.edit().putString("refresh", encrypted)
                    .remove("roots").remove("selected_root").remove("drive_id").remove("drive_root_id")
                    .remove("account_label").remove("auth_pending").remove("auth_started").commit()) {
                // SharedPreferences may update its process memory even when the
                // disk write fails. Do not reuse old in-memory folder grants with it.
                credentialStorageFailed = true; clearAccountMemory(); throw new IOException("Account storage failed");
            }
            requireActive();
            clearAccountMemory(); credentialStorageFailed = false;
            accessToken = access;
            accessExpires = tokenExpiry(token);
        }
    }

    private void installTokens(JSONObject token) throws Exception {
        String access = checkedAccessToken(token);
        String refresh = token.optString("refresh_token", "");
        String encrypted = refresh.isEmpty() ? "" : encrypt(refresh);
        synchronized (ACCOUNT_LOCK) {
            requireActive();
            if (!encrypted.isEmpty() && !prefs.edit().putString("refresh", encrypted).commit()) {
                credentialStorageFailed = true; clearAccountMemory(); throw new IOException("Token storage failed");
            }
            requireActive(); accessToken = access; accessExpires = tokenExpiry(token);
        }
    }
    private static String checkedAccessToken(JSONObject token) throws Exception {
        String access = token.getString("access_token");
        if (access.isEmpty() || !"Bearer".equalsIgnoreCase(token.optString("token_type", "Bearer"))) throw new IOException("Invalid token response");
        return access;
    }
    private static long tokenExpiry(JSONObject token) { return System.currentTimeMillis() + Math.max(60, Math.min(86400, token.optLong("expires_in", 3600))) * 1000; }

    private String access() throws Exception {
        if (credentialStorageFailed) throw failure("NotAllowedError", "OneDrive sign-in could not be saved on this device. Sign in again before syncing.");
        if (!accessToken.isEmpty() && accessExpires > System.currentTimeMillis() + 60000) return accessToken;
        String stored = prefs.getString("refresh", "");
        if (stored.isEmpty()) throw failure("NotAllowedError", "Sign in to OneDrive before syncing.");
        try {
            installTokens(tokenRequest("grant_type=refresh_token&client_id=" + form(clientId)
                    + "&refresh_token=" + form(decrypt(stored)) + "&scope=" + form(SCOPE)));
        } catch (HttpFailure e) {
            if (e.status == 400 || e.status == 401) {
                forgetRefresh();
                throw failure("NotAllowedError", "OneDrive sign-in expired or was revoked. Sign in again; your local notes are kept.");
            }
            throw e;
        } catch (java.security.GeneralSecurityException e) {
            forgetRefresh();
            throw failure("NotAllowedError", "The saved OneDrive sign-in could not be opened on this device. Sign in again.");
        }
        return accessToken;
    }
    private void forgetRefresh() throws Exception {
        synchronized (ACCOUNT_LOCK) {
            requireActive(); accessToken = "";
            if (!prefs.edit().remove("refresh").commit()) throw new IOException("Sign-in storage failed");
        }
    }

    private JSONObject tokenRequest(String body) throws Exception {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        HttpURLConnection c = connection(AUTHORITY + "token", "POST");
        c.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
        try {
            c.setDoOutput(true); c.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream out = c.getOutputStream()) { out.write(bytes); }
            int status = c.getResponseCode();
            if (status < 200 || status >= 300) throw new HttpFailure(status);
            return new JSONObject(new String(readLimited(c.getInputStream(), 1024 * 1024), StandardCharsets.UTF_8));
        } finally { c.disconnect(); }
    }

    private void ensureDrive() throws Exception {
        if (!currentDriveId.isEmpty() && !currentRootId.isEmpty()) return;
        JSONObject drive = graph("GET", "/me/drive?$select=id,name", null, null);
        currentDriveId = safeId(drive.getString("id"));
        JSONObject root = graph("GET", "/drives/" + enc(currentDriveId) + "/root?$select=" + FIELDS, null, null);
        currentRootId = safeId(root.getString("id"));
        accountLabel = drive.optString("name", "OneDrive");
        if (accountLabel.isEmpty()) accountLabel = "OneDrive";
        synchronized (ACCOUNT_LOCK) {
            requireActive();
            if (!prefs.edit().putString("drive_id", currentDriveId).putString("drive_root_id", currentRootId)
                    .putString("account_label", accountLabel).commit()) throw new IOException("Drive storage failed");
        }
        browsed.put(currentDriveId + "!" + currentRootId, root);
    }

    private JSONObject list(JSONObject args) throws Exception {
        ensureDrive();
        String tree = args.optString("treeId", "");
        JSONArray path = path(args.optJSONArray("path"));
        JSONObject parent;
        String drive;
        if (!tree.isEmpty()) { JSONObject root = root(tree); drive = root.getString("driveId"); parent = resolve(root, path); }
        else {
            drive = args.optString("driveId", currentDriveId);
            String item = args.optString("itemId", currentRootId);
            if (!drive.equals(currentDriveId) || (!item.equals(currentRootId) && !browsed.containsKey(drive + "!" + item)))
                throw failure("NotAllowedError", "Choose a folder from the OneDrive browser.");
            parent = graph("GET", itemEndpoint(drive, item) + "?$select=" + FIELDS, null, null);
        }
        requireDirectory(parent);
        JSONArray entries = new JSONArray();
        Set<String> childNames = new HashSet<>();
        String next = (tree.isEmpty() ? itemEndpoint(drive, parent.getString("id"))
                : pathEndpoint(root(tree), path) + (path.length() > 0 ? ":" : ""))
                + "/children?$select=" + FIELDS + "&$top=200";
        int pages = 0;
        while (!next.isEmpty()) {
            if (++pages > 100) throw failure("QuotaExceededError", "This OneDrive folder has too many files. Choose a smaller notebook folder.");
            JSONObject result = graph("GET", next, null, null);
            JSONArray children = result.getJSONArray("value");
            for (int i = 0; i < children.length(); i++) {
                JSONObject child = children.getJSONObject(i);
                // Shared shortcuts can point outside the chosen tree; support only ordinary drive folders/files.
                if (child.has("remoteItem")) continue;
                String name = child.getString("name");
                if (!validName(name)) continue;
                childNames.add(name);
                if (tree.isEmpty()) {
                    if (!child.has("folder")) continue;
                    browsed.put(drive + "!" + safeId(child.getString("id")), child);
                    entries.put(new JSONObject().put("name", name).put("kind", "directory")
                            .put("driveId", drive).put("itemId", child.getString("id")));
                } else {
                    JSONArray childPath = append(path, name);
                    remember(tree, childPath, child);
                    entries.put(handle(tree, childPath, child));
                }
            }
            next = result.optString("@odata.nextLink", "");
            if (!next.isEmpty()) requireGraphURL(next);
        }
        JSONObject out = new JSONObject().put("entries", entries).put("name", parent.optString("name", accountLabel))
                .put("driveId", drive).put("itemId", parent.getString("id"));
        if (!tree.isEmpty()) {
            listedDirectories.put(key(tree, path), childNames);
            out.put("treeId", tree).put("path", path);
        }
        return out;
    }

    private JSONObject select(JSONObject args) throws Exception {
        ensureDrive();
        String drive = safeId(args.getString("driveId")), item = safeId(args.getString("itemId"));
        if (!drive.equals(currentDriveId) || !browsed.containsKey(drive + "!" + item))
            throw failure("NotAllowedError", "Browse to the notebook folder before selecting it.");
        // The whole drive is not a notebook. A concrete folder keeps native writes scoped.
        if (item.equals(currentRootId)) throw failure("NotAllowedError", "Select your Z Note folder, not the whole OneDrive.");
        JSONObject selected = graph("GET", itemEndpoint(drive, item) + "?$select=" + FIELDS, null, null);
        requireDirectory(selected);
        String tree = drive + "!" + item;
        JSONObject root = new JSONObject().put("driveId", drive).put("itemId", item)
                .put("name", selected.getString("name")).put("displayPath", displayPath(selected));
        roots.put(tree, root);
        persistRoots();
        synchronized (ACCOUNT_LOCK) {
            requireActive();
            if (!prefs.edit().putString("selected_root", tree).commit()) throw new IOException("Selection storage failed");
        }
        return rootHandle(tree);
    }

    /** Create a fresh container, then grant only that container. The drive root may
     * be its parent, but is never itself turned into a notebook capability. */
    private JSONObject createNotebook(JSONObject args) throws Exception {
        String drive = safeId(args.getString("driveId")), item = safeId(args.getString("itemId"));
        String folderName = name(args.getString("name"));
        ensureDrive();
        requireNotebookParent(drive, item, currentDriveId, currentRootId, browsed.containsKey(drive + "!" + item));
        JSONObject parent = graph("GET", itemEndpoint(drive, item) + "?$select=" + FIELDS, null, null);
        requireDirectory(parent);
        JSONObject body = new JSONObject().put("name", folderName).put("folder", new JSONObject())
                .put("@microsoft.graph.conflictBehavior", "fail");
        boolean created = false;
        try {
            // Exactly one POST. A lost response must never trigger a blind retry,
            // rename, reuse of an existing folder, or cleanup of cloud contents.
            JSONObject made = graph("POST", itemEndpoint(drive, item) + "/children", body.toString().getBytes(StandardCharsets.UTF_8), null);
            requireDirectory(made);
            String createdId = safeId(made.getString("id"));
            JSONObject reference = made.optJSONObject("parentReference");
            if (createdId.equals(item) || createdId.equals(currentRootId) || !folderName.equals(made.getString("name")) || reference == null
                    || !item.equals(reference.optString("id")) || !drive.equals(reference.optString("driveId")))
                throw failure("DataError", "OneDrive returned an unexpected folder.");
            created = true;
            String tree = drive + "!" + createdId;
            JSONObject root = new JSONObject().put("driveId", drive).put("itemId", createdId)
                    .put("name", folderName).put("displayPath", displayPath(made));
            JSONObject saved = new JSONObject();
            for (Map.Entry<String, JSONObject> entry : roots.entrySet()) saved.put(entry.getKey(), entry.getValue());
            saved.put(tree, root);
            synchronized (ACCOUNT_LOCK) {
                requireActive();
                // Save the grant and selection together, and keep the old in-memory
                // connection if durable storage fails after cloud creation.
                if (!prefs.edit().putString("roots", saved.toString()).putString("selected_root", tree).commit())
                    throw failure("NotAllowedError", "The folder connection could not be saved on this phone.");
                roots.put(tree, root);
                browsed.put(tree, made);
            }
            return rootHandle(tree);
        } catch (Exception e) {
            // An HTTP error or malformed success response can follow a completed
            // POST. Do not suggest a blind retry or expose raw server details.
            throw notebookCreationFailure(folderName, e, created);
        }
    }

    private static ClientException notebookCreationFailure(String folderName, Exception cause, boolean created) {
        if (!created && cause instanceof HttpFailure && ((HttpFailure) cause).status == 409)
            return failure("InvalidModificationError", "A folder named \"" + folderName + "\" already exists. Choose a different name, or use Open existing notebook.");
        String outcome = created ? "The folder \"" + folderName + "\" was created, but Z Note could not finish connecting it. "
                : "Creation of the folder \"" + folderName + "\" could not be confirmed. It may already exist. ";
        return failure(created ? "NotAllowedError" : "NetworkError", outcome
                + "Check OneDrive before creating another folder. Your notes remain on this phone; no existing notebook was replaced or deleted.");
    }

    private static void requireNotebookParent(String drive, String item, String ownDrive, String ownRoot, boolean wasBrowsed) throws ClientException {
        safeId(drive); safeId(item);
        if (!drive.equals(ownDrive) || (!item.equals(ownRoot) && !wasBrowsed))
            throw failure("NotAllowedError", "Choose the new notebook location from the OneDrive browser.");
    }

    private JSONObject stat(JSONObject args) throws Exception {
        String tree = args.getString("treeId"); JSONArray path = path(args.optJSONArray("path"));
        JSONObject metadata;
        try { metadata = resolve(root(tree), path); }
        catch (HttpFailure e) { if (e.status == 404) observed.putIfAbsent(key(tree, path), ""); throw e; }
        // File-handle lookup also runs just before writing. Preserve the earlier sync
        // scan's version so a new PC edit cannot become our expected overwrite target.
        if (metadata.has("file")) observed.putIfAbsent(key(tree, path), etag(metadata));
        return handle(tree, path, metadata);
    }

    private JSONObject mkdir(JSONObject args) throws Exception {
        String tree = args.getString("treeId"), name = name(args.getString("name"));
        JSONArray parentPath = path(args.optJSONArray("path")), childPath = append(parentPath, name);
        JSONObject root = root(tree), parent = resolve(root, parentPath);
        requireDirectory(parent);
        try {
            JSONObject existing = resolve(root, childPath); requireDirectory(existing); return handle(tree, childPath, existing);
        } catch (HttpFailure e) { if (e.status != 404) throw e; }
        JSONObject body = new JSONObject().put("name", name).put("folder", new JSONObject()).put("@microsoft.graph.conflictBehavior", "fail");
        try {
            JSONObject made = graph("POST", pathEndpoint(root, parentPath) + (parentPath.length() > 0 ? ":" : "") + "/children", body.toString().getBytes(StandardCharsets.UTF_8), null);
            Set<String> siblings = listedDirectories.get(key(tree, parentPath)); if (siblings != null) siblings.add(name);
            return handle(tree, childPath, made);
        } catch (HttpFailure e) {
            if (e.status != 409) throw e;
            JSONObject existing = resolve(root, childPath); requireDirectory(existing); return handle(tree, childPath, existing);
        }
    }

    private JSONObject read(JSONObject args) throws Exception {
        String tree = args.getString("treeId"); JSONArray path = path(args.optJSONArray("path")); root(tree);
        long offset = args.optLong("offset", 0); int length = args.optInt("length", CHUNK);
        if (offset < 0 || length < 1 || length > CHUNK) throw failure("TypeMismatchError", "Invalid file read range.");
        String cacheKey = key(tree, path); ReadSnapshot snapshot = reads.get(cacheKey);
        if (offset == 0) {
            JSONObject metadata = resolve(root(tree), path); requireFile(metadata);
            String etag = etag(metadata);
            if (args.has("etag") && !args.getString("etag").equals(etag)) throw conflict();
            long size = metadata.getLong("size");
            if (size < 0 || size > MAX_FILE) throw failure("QuotaExceededError", "This file is larger than the Android 100 MB transfer limit.");
            if (snapshot == null || !snapshot.etag.equals(etag) || snapshot.file.length() != size) {
                if (snapshot != null) { snapshot.file.delete(); reads.remove(cacheKey); }
                reserveCache(size);
                File temporary = File.createTempFile("read-", ".tmp", cacheDir);
                try {
                    download(root(tree).getString("driveId"), metadata.getString("id"), temporary, size);
                    JSONObject after = resolve(root(tree), path);
                    if (!etag.equals(etag(after)) || !metadata.getString("id").equals(after.getString("id"))) throw conflict();
                    snapshot = new ReadSnapshot(); snapshot.file = temporary; snapshot.etag = etag;
                    snapshot.modified = modified(metadata); reads.put(cacheKey, snapshot);
                } catch (Exception e) { temporary.delete(); throw e; }
            }
            remember(tree, path, metadata);
        }
        if (snapshot == null || !snapshot.file.isFile()) throw failure("InvalidStateError", "The file read expired. Sync again to restart it.");
        if (args.has("etag") && !args.getString("etag").equals(snapshot.etag)) throw conflict();
        if (offset > snapshot.file.length()) throw failure("TypeMismatchError", "Invalid file read offset.");
        byte[] bytes = new byte[(int)Math.min(length, snapshot.file.length() - offset)];
        try (RandomAccessFile file = new RandomAccessFile(snapshot.file, "r")) { file.seek(offset); file.readFully(bytes); }
        snapshot.used = System.currentTimeMillis();
        return new JSONObject().put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP)).put("offset", offset)
                .put("nextOffset", offset + bytes.length).put("eof", offset + bytes.length >= snapshot.file.length())
                .put("size", snapshot.file.length()).put("lastModified", snapshot.modified).put("etag", snapshot.etag);
    }

    private JSONObject writeBegin(JSONObject args) throws Exception {
        String tree = args.getString("treeId"); JSONArray path = path(args.optJSONArray("path"));
        JSONObject root = root(tree); long size = args.getLong("size");
        if (path.length() == 0 || size < 0 || size > MAX_FILE) throw failure("QuotaExceededError", "Choose a file no larger than 100 MB.");
        if (writes.size() >= 4) throw failure("InvalidStateError", "Too many file saves are pending. Finish or cancel them first.");
        String cacheKey = key(tree, path);
        String expected = args.has("etag") ? args.optString("etag", "") : expectedVersion(tree, path);
        if (expected == null) throw failure("InvalidStateError", "Read the current OneDrive file information before saving. Sync again.");
        JSONObject current = optionalResolve(root, path);
        checkExpected(expected, current);
        JSONArray parentPath = parentPath(path); JSONObject parent = resolve(root, parentPath); requireDirectory(parent);
        WriteSession write = new WriteSession();
        write.treeId = tree; write.path = path; write.name = path.getString(path.length() - 1); write.expected = expected;
        write.itemId = current == null ? "" : current.getString("id");
        write.mime = args.optString("mime", "application/octet-stream");
        if (write.mime.length() > 120 || write.mime.indexOf('\r') >= 0 || write.mime.indexOf('\n') >= 0) throw failure("TypeMismatchError", "Invalid file type.");
        reserveCache(size); write.file = File.createTempFile("write-", ".tmp", cacheDir);
        write.size = size; write.created = System.currentTimeMillis();
        String id = randomText(24); writes.put(id, write);
        return new JSONObject().put("writeId", id).put("chunkSize", CHUNK);
    }

    private JSONObject writeChunk(JSONObject args) throws Exception {
        WriteSession write = writing(args.getString("writeId"));
        if (write.uncertain) throw failure("InvalidStateError", "The previous save result is unknown. Sync again before saving.");
        String data = args.getString("base64");
        if (data.length() > CHUNK * 4 / 3 + 4 || !data.matches("[A-Za-z0-9+/]*={0,2}")) throw failure("TypeMismatchError", "Invalid transfer data.");
        byte[] bytes;
        try { bytes = Base64.decode(data, Base64.NO_WRAP); } catch (IllegalArgumentException e) { throw failure("TypeMismatchError", "Invalid transfer data."); }
        long offset = args.getLong("offset");
        if (bytes.length > CHUNK || offset != write.received || write.received + bytes.length > write.size) throw failure("InvalidStateError", "File chunks arrived out of order. Restart this save.");
        try (FileOutputStream out = new FileOutputStream(write.file, true)) { out.write(bytes); out.getFD().sync(); }
        write.received += bytes.length;
        return new JSONObject().put("received", write.received);
    }

    private JSONObject writeCommit(JSONObject args) throws Exception {
        String id = args.getString("writeId"); WriteSession write = writing(id);
        if (write.uncertain) throw failure("InvalidStateError", "This save may already have reached OneDrive. Sync again before retrying.");
        if (write.received != write.size || write.file.length() != write.size) throw failure("InvalidStateError", "The complete file has not arrived. The OneDrive copy was not changed.");
        JSONObject root = root(write.treeId), current = optionalResolve(root, write.path);
        checkExpected(write.expected, current);
        if (current != null && !write.itemId.equals(current.getString("id"))) throw conflict();
        // Resolve the final write by the approved root and relative path. A parent
        // moved elsewhere during chunk transfer must not redirect this write.
        String endpoint = pathEndpoint(root, write.path) + ":/content"
                + (current == null ? "?@microsoft.graph.conflictBehavior=fail" : "");
        Map<String, String> headers = new HashMap<>();
        headers.put("Content-Type", write.mime);
        headers.put(write.expected.isEmpty() ? "If-None-Match" : "If-Match", write.expected.isEmpty() ? "*" : write.expected);
        // Never blindly repeat a PUT after a lost response. The next sync re-reads remote state.
        write.uncertain = true;
        try {
            JSONObject saved = graphUpload(endpoint, write.file, headers);
            if (saved.getLong("size") != write.size || (current != null && !saved.getString("id").equals(write.itemId)))
                throw failure("InvalidStateError", "OneDrive returned an unexpected save result. Sync again before continuing.");
            remember(write.treeId, write.path, saved);
            Set<String> siblings = listedDirectories.get(key(write.treeId, parentPath(write.path))); if (siblings != null) siblings.add(write.name);
            ReadSnapshot old = reads.remove(key(write.treeId, write.path)); if (old != null) old.file.delete();
            JSONObject result = handle(write.treeId, write.path, saved); abort(id); return result;
        } catch (HttpFailure e) {
            if (e.status == 409 || e.status == 412 || e.status == 404) { abort(id); throw conflict(); }
            throw failure("NetworkError", "OneDrive did not confirm the save. Your local notes are kept. Sync again to check the remote copy before retrying.");
        } catch (IOException e) {
            throw failure("NetworkError", "The save result is unknown after a connection problem. Your local notes are kept. Sync again before retrying.");
        }
    }

    private JSONObject remove(JSONObject args) throws Exception {
        String tree = args.getString("treeId"); JSONArray path = path(args.optJSONArray("path")); JSONObject root = root(tree);
        if (path.length() == 0) throw failure("NotAllowedError", "The connected notebook folder cannot be removed.");
        JSONObject item = optionalResolve(root, path);
        if (item == null) { observed.put(key(tree, path), ""); return new JSONObject().put("removed", true); }
        requireFile(item);
        String expected = args.has("etag") ? args.optString("etag", "") : expectedVersion(tree, path);
        if (expected == null || expected.isEmpty()) throw failure("InvalidStateError", "Read the OneDrive file before removing it.");
        checkExpected(expected, item);
        Map<String, String> headers = new HashMap<>(); headers.put("If-Match", expected);
        graph("DELETE", pathEndpoint(root, path), null, headers);
        observed.put(key(tree, path), ""); ReadSnapshot snapshot = reads.remove(key(tree, path)); if (snapshot != null) snapshot.file.delete();
        Set<String> siblings = listedDirectories.get(key(tree, parentPath(path))); if (siblings != null) siblings.remove(path.getString(path.length() - 1));
        return new JSONObject().put("removed", true);
    }

    private JSONObject optionalResolve(JSONObject root, JSONArray path) throws Exception {
        try { return resolve(root, path); } catch (HttpFailure e) { if (e.status == 404) return null; throw e; }
    }
    private JSONObject resolve(JSONObject root, JSONArray path) throws Exception {
        String endpoint = pathEndpoint(root, path);
        JSONObject result = graph("GET", endpoint + "?$select=" + FIELDS, null, null);
        if (result.has("remoteItem")) throw failure("NotAllowedError", "Shared-folder shortcuts are not supported. Select a folder in your own OneDrive.");
        return result;
    }
    private static String pathEndpoint(JSONObject root, JSONArray path) throws Exception {
        String endpoint = itemEndpoint(root.getString("driveId"), root.getString("itemId"));
        if (path.length() > 0) {
            StringBuilder suffix = new StringBuilder(":/");
            for (int i = 0; i < path.length(); i++) { if (i > 0) suffix.append('/'); suffix.append(enc(name(path.getString(i)))); }
            endpoint += suffix;
        }
        return endpoint;
    }
    private JSONObject root(String tree) throws ClientException {
        JSONObject root = roots.get(tree);
        if (root == null) throw failure("NotAllowedError", "Select this notebook folder again after signing in.");
        return root;
    }
    private JSONObject rootHandle(String tree) throws Exception {
        JSONObject root = root(tree);
        return new JSONObject().put("androidHandle", true).put("treeId", tree).put("path", new JSONArray())
                .put("name", root.getString("name")).put("kind", "directory").put("displayPath", root.getString("displayPath"));
    }
    private JSONObject handle(String tree, JSONArray path, JSONObject item) throws Exception {
        JSONObject result = new JSONObject().put("androidHandle", true).put("treeId", tree).put("path", path)
                .put("name", item.getString("name")).put("kind", item.has("folder") ? "directory" : "file")
                .put("itemId", item.getString("id")).put("driveId", root(tree).getString("driveId"))
                .put("size", item.optLong("size", 0)).put("lastModified", modified(item)).put("etag", item.optString("eTag", ""));
        if (path.length() == 0) result.put("displayPath", root(tree).getString("displayPath"));
        return result;
    }
    private void remember(String tree, JSONArray path, JSONObject item) throws Exception {
        if (item.has("file")) observed.put(key(tree, path), etag(item));
    }
    private String expectedVersion(String tree, JSONArray path) throws Exception {
        if (path.length() > 0) {
            Set<String> siblings = listedDirectories.get(key(tree, parentPath(path)));
            if (siblings != null && !siblings.contains(path.getString(path.length() - 1))) return "";
        }
        return observed.get(key(tree, path));
    }
    private void persistRoots() throws Exception {
        JSONObject saved = new JSONObject(); for (Map.Entry<String, JSONObject> entry : roots.entrySet()) saved.put(entry.getKey(), entry.getValue());
        synchronized (ACCOUNT_LOCK) {
            requireActive();
            if (!prefs.edit().putString("roots", saved.toString()).commit()) throw new IOException("Folder permission storage failed");
        }
    }
    private String displayPath(JSONObject item) {
        JSONObject parent = item.optJSONObject("parentReference");
        String path = parent == null ? "" : parent.optString("path", ""); int root = path.indexOf("root:");
        String relative = root >= 0 ? Uri.decode(path.substring(root + 5)) : "";
        return "OneDrive" + relative + "/" + item.optString("name", "Z Note notebook");
    }

    private JSONObject graph(String method, String endpoint, byte[] body, Map<String, String> headers) throws Exception {
        String url = endpoint.startsWith("https://") ? endpoint : GRAPH + endpoint; requireGraphURL(url);
        String bearer = access();
        HttpURLConnection c = connection(url, method); c.setRequestProperty("Authorization", "Bearer " + bearer);
        c.setRequestProperty("Accept", "application/json");
        if (headers != null) for (Map.Entry<String, String> h : headers.entrySet()) c.setRequestProperty(h.getKey(), h.getValue());
        try {
            if (body != null) {
                c.setRequestProperty("Content-Type", "application/json"); c.setDoOutput(true); c.setFixedLengthStreamingMode(body.length);
                try (OutputStream out = c.getOutputStream()) { out.write(body); }
            }
            int status = c.getResponseCode();
            if (status < 200 || status >= 300) { if (status == 401) accessExpires = 0; throw new HttpFailure(status); }
            if (status == 204) return new JSONObject();
            byte[] bytes = readLimited(c.getInputStream(), 4 * 1024 * 1024);
            return bytes.length == 0 ? new JSONObject() : new JSONObject(new String(bytes, StandardCharsets.UTF_8));
        } finally { c.disconnect(); }
    }
    private JSONObject graphUpload(String endpoint, File file, Map<String, String> headers) throws Exception {
        String url = GRAPH + endpoint; requireGraphURL(url);
        String bearer = access();
        HttpURLConnection c = connection(url, "PUT"); c.setRequestProperty("Authorization", "Bearer " + bearer);
        for (Map.Entry<String, String> h : headers.entrySet()) c.setRequestProperty(h.getKey(), h.getValue());
        try {
            c.setDoOutput(true); c.setFixedLengthStreamingMode(file.length());
            try (InputStream in = new FileInputStream(file); OutputStream out = c.getOutputStream()) { copy(in, out, file.length()); }
            int status = c.getResponseCode(); if (status < 200 || status >= 300) { if (status == 401) accessExpires = 0; throw new HttpFailure(status); }
            return new JSONObject(new String(readLimited(c.getInputStream(), 1024 * 1024), StandardCharsets.UTF_8));
        } finally { c.disconnect(); }
    }
    private void download(String drive, String item, File destination, long expected) throws Exception {
        String url = GRAPH + itemEndpoint(drive, item) + "/content";
        boolean graphRequest = true;
        for (int redirects = 0; redirects < 6; redirects++) {
            if (graphRequest) requireGraphURL(url); else requireDownloadURL(url);
            String bearer = graphRequest ? access() : "";
            HttpURLConnection c = connection(url, "GET");
            if (graphRequest) c.setRequestProperty("Authorization", "Bearer " + bearer);
            try {
                int status = c.getResponseCode();
                if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                    String target = c.getHeaderField("Location"); if (target == null) throw new IOException("Missing download redirect");
                    url = new URL(new URL(url), target).toString(); graphRequest = false; continue;
                }
                if (status != 200) throw new HttpFailure(status);
                try (InputStream in = c.getInputStream(); FileOutputStream out = new FileOutputStream(destination)) { copy(in, out, expected); out.getFD().sync(); }
                if (destination.length() != expected) throw new IOException("Incomplete download");
                return;
            } finally { c.disconnect(); }
        }
        throw new IOException("Too many redirects");
    }

    private HttpURLConnection connection(String url, String method) throws Exception {
        requireActive();
        HttpURLConnection c = (HttpURLConnection)new URL(url).openConnection();
        c.setInstanceFollowRedirects(false); c.setConnectTimeout(15000); c.setReadTimeout(45000);
        c.setUseCaches(false); c.setRequestMethod(method); activeConnection = c;
        if (!active()) { c.disconnect(); requireActive(); }
        return c;
    }
    private static void requireGraphURL(String value) throws Exception {
        URL url = new URL(value);
        if (!"https".equals(url.getProtocol()) || !"graph.microsoft.com".equalsIgnoreCase(url.getHost())
                || (url.getPort() != -1 && url.getPort() != 443) || url.getUserInfo() != null || !url.getPath().startsWith("/v1.0/"))
            throw failure("SecurityError", "OneDrive returned an unexpected API address.");
    }
    private static void requireDownloadURL(String value) throws Exception {
        URL url = new URL(value); String host = url.getHost().toLowerCase(java.util.Locale.ROOT);
        boolean microsoft = host.endsWith(".1drv.com") || host.endsWith(".live.com") || host.endsWith(".sharepoint.com")
                || host.endsWith(".sharepoint-df.com") || host.endsWith(".sharepointonline.com") || host.endsWith(".onedrive.com")
                || host.equals("graph.microsoft.com");
        if (!"https".equals(url.getProtocol()) || (url.getPort() != -1 && url.getPort() != 443) || url.getUserInfo() != null || !microsoft)
            throw failure("SecurityError", "OneDrive returned an unsupported download address. No sign-in token was sent to it.");
    }
    private static byte[] readLimited(InputStream stream, int limit) throws IOException {
        try (InputStream in = stream; ByteArrayOutputStream out = new ByteArrayOutputStream()) { copy(in, out, limit); return out.toByteArray(); }
    }
    private static void copy(InputStream in, OutputStream out, long limit) throws IOException {
        byte[] buffer = new byte[32768]; long total = 0; int n;
        while ((n = in.read(buffer)) != -1) { total += n; if (total > limit) throw new IOException("Transfer exceeded its expected size"); out.write(buffer, 0, n); }
    }
    private SecretKey key() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore"); store.load(null);
        if (store.containsAlias(KEY_ALIAS)) return (SecretKey)store.getKey(KEY_ALIAS, null);
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }
    private String encrypt(String plain) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding"); cipher.init(Cipher.ENCRYPT_MODE, key());
        byte[] encrypted = cipher.doFinal(plain.getBytes(StandardCharsets.UTF_8));
        return Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) + "." + Base64.encodeToString(encrypted, Base64.NO_WRAP);
    }
    private String decrypt(String stored) throws Exception {
        String[] pieces = stored.split("\\.", -1); if (pieces.length != 2) throw new java.security.GeneralSecurityException("Invalid encrypted value");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Base64.decode(pieces[0], Base64.NO_WRAP)));
        return new String(cipher.doFinal(Base64.decode(pieces[1], Base64.NO_WRAP)), StandardCharsets.UTF_8);
    }
    private String randomText(int bytes) { byte[] value = new byte[bytes]; random.nextBytes(value); return Base64.encodeToString(value, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP); }
    private static String form(String value) throws Exception { return URLEncoder.encode(value, "UTF-8"); }
    private static String enc(String value) { return Uri.encode(value); }
    private static String itemEndpoint(String drive, String item) throws ClientException { return "/drives/" + enc(safeId(drive)) + "/items/" + enc(safeId(item)); }
    private static String safeId(String value) throws ClientException {
        if (value == null || value.isEmpty() || value.length() > 256 || !value.matches("[A-Za-z0-9!._-]+")) throw failure("TypeMismatchError", "Invalid OneDrive item identifier.");
        return value;
    }
    static boolean validName(String value) {
        if (value == null || value.isEmpty() || value.length() > 255 || value.equals(".") || value.equals("..") || value.endsWith(".") || value.endsWith(" ")) return false;
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c < 32 || c == 127 || "/\\:*?\"<>|".indexOf(c) >= 0) return false;
        }
        return true;
    }
    private static String name(String value) throws ClientException { if (!validName(value)) throw failure("TypeMismatchError", "This OneDrive file name is not supported."); return value; }
    private static JSONArray path(JSONArray source) throws Exception {
        JSONArray out = new JSONArray(); if (source == null) return out;
        if (source.length() > 40) throw failure("TypeMismatchError", "The notebook path is too deep.");
        for (int i = 0; i < source.length(); i++) out.put(name(source.getString(i))); return out;
    }
    private static JSONArray append(JSONArray path, String name) throws Exception { JSONArray out = new JSONArray(path.toString()); out.put(name(name)); return out; }
    private static JSONArray parentPath(JSONArray path) throws Exception { JSONArray out = new JSONArray(); for (int i = 0; i < path.length() - 1; i++) out.put(path.getString(i)); return out; }
    private static String key(String tree, JSONArray path) { return tree + "\n" + path.toString(); }
    private static String etag(JSONObject item) throws ClientException { String value = item.optString("eTag", ""); if (value.isEmpty()) throw failure("InvalidStateError", "OneDrive did not provide a file version. Sync was stopped to protect your notes."); return value; }
    private static long modified(JSONObject item) throws ClientException {
        try { return Instant.parse(item.getString("lastModifiedDateTime")).toEpochMilli(); }
        catch (Exception ignored) { throw failure("InvalidStateError", "OneDrive did not provide a file modification time. Sync was stopped."); }
    }
    private static void requireDirectory(JSONObject item) throws ClientException { if (!item.has("folder") || item.has("remoteItem")) throw failure("TypeMismatchError", "Choose an ordinary OneDrive folder."); }
    private static void requireFile(JSONObject item) throws ClientException { if (!item.has("file") || item.has("remoteItem")) throw failure("TypeMismatchError", "This item is not a regular OneDrive file."); }
    private static void checkExpected(String expected, JSONObject item) throws ClientException {
        if (expected.isEmpty()) { if (item != null) throw conflict(); }
        else { if (item == null) throw conflict(); requireFile(item); if (!expected.equals(etag(item))) throw conflict(); }
    }
    private WriteSession writing(String id) throws ClientException { WriteSession write = writes.get(id); if (write == null) throw failure("InvalidStateError", "The pending save has expired. Sync again."); return write; }
    private void abort(String id) { WriteSession write = writes.remove(id); if (write != null) write.file.delete(); }
    private void clearTransfers() { for (ReadSnapshot read : reads.values()) read.file.delete(); reads.clear(); for (WriteSession write : writes.values()) write.file.delete(); writes.clear(); }
    private static void clearTransferFiles(File directory) {
        File[] files = directory.listFiles();
        if (files != null) for (File file : files) if (file.isFile()) file.delete();
        directory.delete();
    }
    private void reserveCache(long additional) throws ClientException {
        long total = 0; for (ReadSnapshot read : reads.values()) total += read.file.length(); for (WriteSession write : writes.values()) total += write.size;
        for (String key : new ArrayList<>(reads.keySet())) {
            if (total + additional <= MAX_CACHE && reads.size() < 8) break;
            ReadSnapshot read = reads.remove(key); total -= read.file.length(); read.file.delete();
        }
        if (total + additional > MAX_CACHE) throw failure("QuotaExceededError", "Not enough transfer cache space. Finish pending saves and try again.");
    }
    private void pruneTransfers() {
        long cutoff = System.currentTimeMillis() - AUTH_LIFETIME;
        for (String id : new ArrayList<>(writes.keySet())) if (writes.get(id).created < cutoff) abort(id);
        for (String id : new ArrayList<>(reads.keySet())) if (reads.get(id).used < cutoff) { ReadSnapshot read = reads.remove(id); read.file.delete(); }
    }
    static boolean validClientId(String value) { return value != null && value.matches("[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}"); }
    private static ClientException conflict() { return failure("InvalidModificationError", "This OneDrive file changed on another device. Your local notes are kept. Sync again before saving."); }
    private static ClientException failure(String code, String message) { return new ClientException(code, message); }
    private static ClientException httpError(int status) {
        if (status == 404) return failure("NotFoundError", "This OneDrive file or folder was not found.");
        if (status == 401 || status == 403) return failure("NotAllowedError", "OneDrive access was denied. Sign in again or ask your organization to allow Z Note.");
        if (status == 409 || status == 412) return conflict();
        if (status == 413 || status == 507) return failure("QuotaExceededError", "OneDrive cannot store this file. Check file size and free storage.");
        if (status == 429) return failure("NetworkError", "OneDrive is limiting requests. Wait a moment, then sync again.");
        return failure("NetworkError", "OneDrive did not finish the request. Your local notes are kept. Try syncing again.");
    }
}

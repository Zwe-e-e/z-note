package io.github.zweeee.znote;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.Base64;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebViewAssetLoader;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import org.json.JSONObject;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.security.KeyStore;
import java.util.Collections;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Offline app UI; only this bundled origin can invoke native operations. */
public final class MainActivity extends Activity {
    private static final String ORIGIN = "https://appassets.androidplatform.net";
    private static final String START = ORIGIN + "/assets/www/index.html";
    private static final int PICK_FILE = 41, SAVE_FILE = 42;
    private static final long MAX_EXPORT = 100L * 1024 * 1024;
    private WebView web;
    private GoogleDriveClient google;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private ValueCallback<Uri[]> fileCallback;
    private boolean awake, foreground;
    private final Map<String, Export> exports = new HashMap<>();
    private Export saving;
    private String saveRequest;
    private JavaScriptReplyProxy saveReply;

    private static final class Export {
        File file; String id, name, mime; long size, written;
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        worker.execute(this::forgetRetiredAccount);
        google = new GoogleDriveClient(this, worker);
        web = new WebView(this);
        FrameLayout frame = new FrameLayout(this);
        frame.setBackgroundColor(Color.rgb(252, 248, 236));
        frame.addView(web, new FrameLayout.LayoutParams(-1, -1));
        // Android 15+ enforces edge-to-edge; keep the editor above bars and IME.
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            frame.setOnApplyWindowInsetsListener((v, insets) -> {
                android.graphics.Insets safe = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(safe.left, safe.top, safe.right, safe.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        setContentView(frame);
        if (Build.VERSION.SDK_INT >= 33) getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
            android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true); // user-selected file input URIs only
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setMediaPlaybackRequiresUserGesture(true);
        settings.setSupportMultipleWindows(false);
        settings.setTextZoom(100);
        WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this)).build();
        web.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (isLocal(uri) && "GET".equals(request.getMethod())) {
                    WebResourceResponse result = loader.shouldInterceptRequest(uri);
                    if (result != null) {
                        Map<String, String> headers = new HashMap<>();
                        headers.put("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' blob: data:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
                        headers.put("X-Content-Type-Options", "nosniff");
                        result.setResponseHeaders(headers);
                        return result;
                    }
                }
                return new WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (isLocal(request.getUrl())) return false;
                if (request.isForMainFrame() && request.hasGesture()) openExternal(request.getUrl());
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
                String[] types = params.getAcceptTypes();
                ArrayList<String> mimeTypes = new ArrayList<>();
                if (types != null) for (String group : types) for (String value : group.split(",")) {
                    String type = value.trim().toLowerCase(java.util.Locale.ROOT);
                    if (type.equals(".json")) type = "application/json";
                    if (type.matches("[a-z0-9.+-]+/[a-z0-9.*+-]+") && !mimeTypes.contains(type)) mimeTypes.add(type);
                }
                if (mimeTypes.size() == 1) intent.setType(mimeTypes.get(0));
                else if (!mimeTypes.isEmpty()) intent.putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes.toArray(new String[0]));
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                try { startActivityForResult(intent, PICK_FILE); }
                catch (Exception e) { fileCallback.onReceiveValue(null); fileCallback = null; }
                return true;
            }
        });
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            new AlertDialog.Builder(this).setTitle("Update Android System WebView")
                .setMessage("Update Android System WebView or Chrome, then reopen Z Note. Your notes will stay on this phone.")
                .setPositiveButton("Close", (d, w) -> finish()).setCancelable(false).show();
            return;
        }
        WebViewCompat.addWebMessageListener(web, "ZNoteAndroid", Collections.singleton(ORIGIN),
            (view, message, origin, mainFrame, reply) -> {
                if (!mainFrame || !isLocal(origin)) return;
                String raw = message.getData();
                if (raw == null || raw.length() > 350000) return;
                worker.execute(() -> dispatch(raw, reply));
            });
        web.loadUrl(START);
    }

    // Clear only credentials and folder grants from older builds. Notebook data
    // lives in WebView storage, and Google Drive uses a separate preferences file.
    private void forgetRetiredAccount() {
        deleteSharedPreferences("znote_onedrive");
        try {
            KeyStore store = KeyStore.getInstance("AndroidKeyStore");
            store.load(null);
            String alias = "znote.onedrive.tokens.v1";
            if (store.containsAlias(alias)) store.deleteEntry(alias);
        } catch (Exception ignored) {
            // Keystore may be unavailable while locked. Retry on next launch.
        }
    }

    private static boolean isLocal(Uri uri) {
        return "https".equals(uri.getScheme()) && "appassets.androidplatform.net".equals(uri.getHost()) && (uri.getPort() == -1 || uri.getPort() == 443);
    }

    private void dispatch(String raw, JavaScriptReplyProxy reply) {
        String id = "";
        try {
            JSONObject message = new JSONObject(raw);
            id = message.getString("id");
            if (!id.matches("[a-zA-Z0-9_-]{1,80}")) return;
            String method = message.getString("method");
            JSONObject args = message.optJSONObject("args");
            if (args == null) args = new JSONObject();
            JSONObject result;
            if (method.startsWith("google.")) result = google.call(method, args);
            else if (method.equals("awake.set")) {
                awake = args.getBoolean("enabled");
                runOnUiThread(this::applyAwake);
                result = new JSONObject().put("enabled", awake);
            } else if (method.equals("app.openExternal")) {
                Uri uri = Uri.parse(args.getString("url"));
                if (!"https".equals(uri.getScheme()) && !"http".equals(uri.getScheme())) throw new IllegalArgumentException("Only web links can be opened.");
                runOnUiThread(() -> openExternal(uri));
                result = new JSONObject();
            } else if (method.equals("app.copyText")) {
                String text = args.getString("text");
                if (text.length() > 100000) throw new IllegalArgumentException("Text is too long to copy.");
                runOnUiThread(() -> ((ClipboardManager) getSystemService(CLIPBOARD_SERVICE)).setPrimaryClip(ClipData.newPlainText("Z Note", text)));
                result = new JSONObject();
            } else if (method.equals("export.begin")) result = beginExport(args);
            else if (method.equals("export.chunk")) result = writeExport(args);
            else if (method.equals("export.abort")) {
                Export item = exports.remove(args.getString("writeId"));
                if (item != null) item.file.delete();
                result = new JSONObject();
            } else if (method.equals("export.finish")) {
                finishExport(args, id, reply); return;
            } else throw new IllegalArgumentException("This Android operation is not supported.");
            respond(reply, id, result, null, null);
        } catch (GoogleDriveClient.Failure error) {
            respond(reply, id, null, error.code, error.getMessage());
        } catch (Exception error) {
            respond(reply, id, null, "OperationError", error.getMessage() == null ? "The operation could not finish." : error.getMessage());
        }
    }

    private JSONObject beginExport(JSONObject args) throws Exception {
        long size = args.getLong("size");
        if (size < 0 || size > MAX_EXPORT) throw new IllegalArgumentException("Backups are limited to 100 MB on Android.");
        if (!exports.isEmpty()) throw new IllegalStateException("Finish the current file save first.");
        Export item = new Export();
        item.id = UUID.randomUUID().toString(); item.size = size;
        item.name = args.getString("name").replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_");
        if (item.name.isEmpty() || item.name.length() > 180) throw new IllegalArgumentException("Invalid file name.");
        item.mime = args.optString("mime", "application/octet-stream");
        if (!item.mime.matches("[a-zA-Z0-9.+-]+/[a-zA-Z0-9.+-]+")) item.mime = "application/octet-stream";
        item.file = File.createTempFile("znote-export-", ".tmp", getCacheDir());
        exports.put(item.id, item);
        return new JSONObject().put("writeId", item.id);
    }

    private JSONObject writeExport(JSONObject args) throws Exception {
        Export item = exports.get(args.getString("writeId"));
        if (item == null || item == saving) throw new IllegalArgumentException("This file save has expired.");
        byte[] chunk = Base64.decode(args.getString("base64"), Base64.DEFAULT);
        if (chunk.length > 196608 || args.getLong("offset") != item.written || item.written + chunk.length > item.size) throw new IllegalArgumentException("File data arrived out of order.");
        try (FileOutputStream out = new FileOutputStream(item.file, true)) { out.write(chunk); }
        item.written += chunk.length;
        return new JSONObject().put("written", item.written);
    }

    private void finishExport(JSONObject args, String id, JavaScriptReplyProxy reply) throws Exception {
        Export item = exports.get(args.getString("writeId"));
        if (item == null || saving != null || item.written != item.size) throw new IllegalArgumentException("The file is not ready to save.");
        saving = item; saveRequest = id; saveReply = reply;
        runOnUiThread(() -> {
            Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType(item.mime).putExtra(Intent.EXTRA_TITLE, item.name);
            try { startActivityForResult(intent, SAVE_FILE); }
            catch (Exception error) { completeExport(null); }
        });
    }

    private void completeExport(Uri target) {
        final Export item = saving;
        final String id = saveRequest;
        final JavaScriptReplyProxy reply = saveReply;
        if (item == null) return;
        worker.execute(() -> {
            try {
                if (target == null) { respond(reply, id, null, "AbortError", "File save cancelled."); return; }
                try (FileInputStream in = new FileInputStream(item.file); OutputStream out = getContentResolver().openOutputStream(target, "wt")) {
                    if (out == null) throw new IllegalStateException("The selected location is not writable.");
                    byte[] chunk = new byte[65536]; int count;
                    while ((count = in.read(chunk)) != -1) out.write(chunk, 0, count);
                    out.flush();
                }
                respond(reply, id, new JSONObject().put("saved", true), null, null);
            } catch (Exception error) { respond(reply, id, null, "OperationError", "The file could not be saved. Please choose another location."); }
            finally { item.file.delete(); exports.remove(item.id); saving = null; saveReply = null; saveRequest = null; }
        });
    }

    private void respond(JavaScriptReplyProxy reply, String id, JSONObject result, String code, String error) {
        try {
            JSONObject response = new JSONObject().put("id", id).put("ok", error == null);
            if (error == null) response.put("result", result == null ? new JSONObject() : result);
            else response.put("error", new JSONObject().put("name", code).put("message", error));
            runOnUiThread(() -> {
                try { if (!isFinishing() && !isDestroyed()) reply.postMessage(response.toString()); }
                catch (Exception ignored) { /* The originating page may already have closed. */ }
            });
        } catch (Exception ignored) { /* A closed WebView cannot receive a response. */ }
    }

    private void openExternal(Uri uri) {
        if (!"https".equals(uri.getScheme()) && !"http".equals(uri.getScheme())) return;
        try { startActivity(new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)); }
        catch (Exception error) { Toast.makeText(this, "No browser is available to open this link.", Toast.LENGTH_LONG).show(); }
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == PICK_FILE && fileCallback != null) {
            fileCallback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data)); fileCallback = null;
        } else if (request == SAVE_FILE) completeExport(result == RESULT_OK && data != null ? data.getData() : null);
        else google.acceptResult(request, result, data);
    }
    private void applyAwake() {
        if (awake && foreground) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }
    @Override protected void onResume() { super.onResume(); foreground = true; applyAwake(); if (web != null) web.onResume(); }
    @Override protected void onPause() {
        foreground = false; applyAwake();
        if (web != null) { web.evaluateJavascript("window.ZN&&ZN.android&&ZN.android.background()", null); web.onPause(); }
        super.onPause();
    }
    // API 26–32 fallback; API 33+ uses the dispatcher registered in onCreate.
    @android.annotation.SuppressLint("GestureBackNavigation")
    @SuppressWarnings("deprecation") @Override public void onBackPressed() { handleBack(); }
    private void handleBack() {
        if (web == null) { moveTaskToBack(true); return; }
        web.evaluateJavascript("window.ZN&&ZN.android&&ZN.android.back()", result -> {
            if (!"true".equals(result)) {
                web.evaluateJavascript("window.ZN&&ZN.android&&ZN.android.background()", null);
                moveTaskToBack(true);
            }
        });
    }
    @Override protected void onDestroy() {
        if (fileCallback != null) fileCallback.onReceiveValue(null);
        if (google != null) google.close();
        worker.shutdownNow();
        if (web != null) web.destroy();
        super.onDestroy();
    }
}

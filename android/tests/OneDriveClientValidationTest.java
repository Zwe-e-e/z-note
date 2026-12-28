package io.github.zweeee.znote;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;

/** JVM checks of the production client's input/URL trust boundaries. No Android runtime, account or network is used. */
public final class OneDriveClientValidationTest {
    private static int checks;
    private static void check(boolean condition, String description) {
        checks++;
        if (!condition) throw new AssertionError(description);
    }
    private static boolean accepted(String method, String input) throws Exception {
        Method test = OneDriveClient.class.getDeclaredMethod(method, String.class);
        test.setAccessible(true);
        try { test.invoke(null, input); return true; }
        catch (InvocationTargetException e) {
            if (!(e.getCause() instanceof OneDriveClient.ClientException)) throw e;
            return false;
        }
    }
    private static boolean notebookParent(String drive, String item, String ownDrive, String ownRoot, boolean browsed) throws Exception {
        Method method = OneDriveClient.class.getDeclaredMethod("requireNotebookParent", String.class, String.class, String.class, String.class, boolean.class);
        method.setAccessible(true);
        try { method.invoke(null, drive, item, ownDrive, ownRoot, browsed); return true; }
        catch (InvocationTargetException e) {
            if (!(e.getCause() instanceof OneDriveClient.ClientException)) throw e;
            check(((OneDriveClient.ClientException)e.getCause()).code.equals("NotAllowedError") || ((OneDriveClient.ClientException)e.getCause()).code.equals("TypeMismatchError"), "Reject parent with a bounded native error");
            return false;
        }
    }
    private static OneDriveClient.ClientException creationFailure(Exception cause, boolean created) throws Exception {
        Method method = OneDriveClient.class.getDeclaredMethod("notebookCreationFailure", String.class, Exception.class, boolean.class);
        method.setAccessible(true);
        return (OneDriveClient.ClientException) method.invoke(null, "Holiday", cause, created);
    }
    private static Exception httpFailure(int status) throws Exception {
        Class<?> type = Class.forName("io.github.zweeee.znote.OneDriveClient$HttpFailure");
        java.lang.reflect.Constructor<?> constructor = type.getDeclaredConstructor(int.class);
        constructor.setAccessible(true);
        return (Exception) constructor.newInstance(status);
    }
    public static void main(String[] ignored) throws Exception {
        String[] allowed = { "Z Note notebook", "pages", "abc1234.json", "My receipt.pdf", "中文笔记", "Project (2026)", "a-b_c.d" };
        for (String name : allowed) check(OneDriveClient.validName(name), "Valid notebook name: " + name);
        String[] denied = { "", ".", "..", "../notes", "pages/secret", "pages\\secret", "C:\\Notes", "hello?", "a*b", "a\"b", "a<b", "a>b", "a|b", "a\u0000b", "a\nb\nc", "a\r\nb", "a\u007fb", "name.", "name " };
        for (String name : denied) check(!OneDriveClient.validName(name), "Reject unsafe file name");
        check(!OneDriveClient.validName(null), "Reject missing name");
        check(!OneDriveClient.validName("x".repeat(256)), "Bound file name length");
        check(OneDriveClient.validClientId("01234567-89ab-cdef-0123-456789abcdef"), "Allow public app UUID");
        check(!OneDriveClient.validClientId("secret-value"), "Do not accept a client secret as application ID");
        check(!OneDriveClient.validClientId("01234567-89ab-cdef-0123-456789abcdef\n"), "Reject trailing newline in app ID");
        check(accepted("requireGraphURL", "https://graph.microsoft.com/v1.0/me/drive"), "Allow Microsoft Graph v1");
        check(accepted("requireGraphURL", "https://graph.microsoft.com:443/v1.0/me/drive?$skiptoken=x"), "Allow pagination on expected origin");
        String[] graphDenied = {
            "http://graph.microsoft.com/v1.0/me/drive", "https://graph.microsoft.com.evil.test/v1.0/me/drive",
            "https://evil.test/v1.0/me/drive", "https://user:pass@graph.microsoft.com/v1.0/me/drive",
            "https://graph.microsoft.com:8443/v1.0/me/drive", "https://graph.microsoft.com/beta/me/drive"
        };
        for (String url : graphDenied) check(!accepted("requireGraphURL", url), "Reject wrong Graph origin/version");
        check(accepted("requireDownloadURL", "https://example.files.1drv.com/temporary-download"), "Allow OneDrive download host");
        check(accepted("requireDownloadURL", "https://company-my.sharepoint.com/personal/download"), "Allow business OneDrive download host");
        String[] downloadDenied = {
            "http://example.files.1drv.com/file", "https://files.1drv.com.evil.test/file", "https://127.0.0.1/file",
            "https://localhost/file", "https://evil.test/file", "https://user:pass@company.sharepoint.com/file",
            "https://company.sharepoint.com:8443/file"
        };
        for (String url : downloadDenied) check(!accepted("requireDownloadURL", url), "Reject arbitrary download destination");
        check(accepted("safeId", "b!ABC_123-xyz.4"), "Allow business drive identifier");
        check(!accepted("safeId", "../root"), "Reject identifier traversal");
        check(!accepted("safeId", "id?select=token"), "Reject identifier query injection");
        check(notebookParent("own-drive", "root", "own-drive", "root", false), "Permit creation at own-drive root without granting root selection");
        check(notebookParent("own-drive", "folder123", "own-drive", "root", true), "Permit creation inside browsed own-drive folder");
        check(!notebookParent("other-drive", "root", "own-drive", "root", true), "Reject cross-drive parent even if its item was browsed");
        check(!notebookParent("own-drive", "unguessed-folder", "own-drive", "root", false), "Reject arbitrary unbrowsed parent");
        check(!notebookParent("other-drive", "folder123", "own-drive", "root", false), "Reject unbrowsed foreign-drive parent");
        check(!notebookParent("own-drive", "../root", "own-drive", "root", true), "Reject traversal in parent identifier");
        check(!notebookParent("own-drive?secret=x", "root", "own-drive?secret=x", "root", true), "Reject unsafe drive identifiers before network use");
        OneDriveClient.ClientException duplicate = creationFailure(httpFailure(409), false);
        check(duplicate.code.equals("InvalidModificationError"), "A definite name conflict remains a conflict, not an uncertain creation");
        check(duplicate.getMessage().contains("already exists") && duplicate.getMessage().contains("Open existing notebook"), "A name conflict offers opening the existing folder without reusing it automatically");
        for (int status : new int[] { 400, 401, 403, 404, 429, 500, 503 }) {
            OneDriveClient.ClientException error = creationFailure(httpFailure(status), false);
            check(error.code.equals("NetworkError"), "Other creation HTTP failures retain uncertain-outcome handling");
            check(error.getMessage().contains("may already exist") && error.getMessage().contains("Check OneDrive before creating another folder"), "Creation HTTP failure does not suggest blindly retrying or syncing the old connection");
        }
        for (Exception cause : new Exception[] { new java.io.IOException("private server response"), new IllegalArgumentException("private malformed success response") }) {
            OneDriveClient.ClientException error = creationFailure(cause, false);
            check(error.getMessage().contains("Holiday") && error.getMessage().contains("may already exist"), "Lost or malformed success response identifies the possibly created folder");
            check(!error.getMessage().contains("private") && error.getMessage().contains("notes remain on this phone"), "Only bounded recovery details are exposed after unknown creation");
        }
        OneDriveClient.ClientException disconnected = creationFailure(new java.io.IOException("private storage failure"), true);
        check(disconnected.code.equals("NotAllowedError"), "Confirmed creation with a connection-save failure stays distinct");
        check(disconnected.getMessage().contains("was created") && disconnected.getMessage().contains("could not finish connecting"), "A confirmed created folder is not reported as absent");
        check(disconnected.getMessage().contains("Check OneDrive before creating another folder") && !disconnected.getMessage().contains("private"), "Storage failure gives safe recovery guidance without raw details");
        System.out.println("OneDrive client validation: " + checks + " checks passed.");
    }
}

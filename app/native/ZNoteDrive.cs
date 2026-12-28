// Google Drive is optional. The editor can request notebook operations only.
// OAuth secrets, access tokens, HTTP destinations and headers stay in this host.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using JsonObject = System.Collections.Generic.Dictionary<string, object>;

namespace ZNote.NativeHost
{
    internal sealed class DriveError : Exception
    {
        internal readonly string Name;
        internal DriveError(string name, string message) : base(message) { Name = name; }
    }

    internal sealed class DriveReply
    {
        internal readonly int Status;
        internal readonly byte[] Body;
        internal readonly string ETag, ContentRange;
        internal DriveReply(int status, byte[] body, string tag, string range)
        {
            Status = status; Body = body; ETag = tag; ContentRange = range;
        }
        internal JsonObject Json()
        {
            JsonObject value = UpdateFiles.Json(4 * 1024 * 1024).Deserialize<JsonObject>(new UTF8Encoding(false, true).GetString(Body));
            if (value == null) throw new DriveError("DataError", "Drive returned an incomplete response.");
            return value;
        }
    }

    internal static class DriveHttp
    {
        private static DriveError Failure(int status)
        {
            switch (status)
            {
                case 401: return new DriveError("NotAllowedError", "Sign in to Google Drive again.");
                case 403: return new DriveError("OperationError", "Google Drive denied access. Check your permissions, account and storage.");
                case 404: return new DriveError("NotFoundError", "A notebook item is missing. Check the folder in My Drive.");
                case 409: case 412: case 416: return new DriveError("InvalidModificationError", "The notebook changed on another device. Sync again to check the latest version.");
                case 429: return new DriveError("NetworkError", "Google Drive is limiting requests. Wait a moment and sync again.");
                default: return new DriveError("NetworkError", "Drive did not confirm this operation. Your local notes are kept. Check your connection and sync again.");
            }
        }

        internal static DriveReply Request(DriveAccount account, string method, string path,
            Dictionary<string, string> query, Dictionary<string, string> headers, byte[] body, int limit)
        {
            if ((method != "GET" && method != "POST" && method != "PATCH") ||
                !Regex.IsMatch(path, @"\A/(?:upload/)?drive/v3/files(?:/[a-zA-Z0-9_-]{1,256})?\z") ||
                limit < 0 || limit > 100 * 1024 * 1024) throw new InvalidOperationException();
            var url = new StringBuilder("https://www.googleapis.com").Append(path);
            bool first = true;
            if (query != null) foreach (var item in query)
            {
                url.Append(first ? '?' : '&').Append(Uri.EscapeDataString(item.Key)).Append('=').Append(Uri.EscapeDataString(item.Value));
                first = false;
            }
            for (int attempt = 0; ; ++attempt)
            {
                string token = account.Token();
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(url.ToString());
                request.Method = method;
                request.Timeout = request.ReadWriteTimeout = 90000;
                request.AllowAutoRedirect = false;
                request.AllowWriteStreamBuffering = false;
                request.CachePolicy = new System.Net.Cache.RequestCachePolicy(System.Net.Cache.RequestCacheLevel.NoCacheNoStore);
                request.Headers[HttpRequestHeader.Authorization] = "Bearer " + token;
                if (headers != null) foreach (var field in headers)
                {
                    switch (field.Key.ToLowerInvariant())
                    {
                        case "content-type": request.ContentType = field.Value; break;
                        case "accept-encoding": request.Headers[HttpRequestHeader.AcceptEncoding] = "identity"; break;
                        case "if-match": request.Headers[HttpRequestHeader.IfMatch] = field.Value; break;
                        case "range":
                            var range = Regex.Match(field.Value, @"\Abytes=([0-9]+)-([0-9]+)\z");
                            if (!range.Success) throw new InvalidOperationException();
                            request.AddRange(Int32.Parse(range.Groups[1].Value, CultureInfo.InvariantCulture),
                                             Int32.Parse(range.Groups[2].Value, CultureInfo.InvariantCulture));
                            break;
                        default: throw new InvalidOperationException();
                    }
                }
                try
                {
                    if (body != null)
                    {
                        request.ContentLength = body.Length;
                        using (var stream = request.GetRequestStream()) stream.Write(body, 0, body.Length);
                    }
                    using (var response = (HttpWebResponse)request.GetResponse())
                    {
                        int status = (int)response.StatusCode;
                        if (status < 200 || status > 299 || response.ContentLength > limit) throw Failure(status);
                        using (var source = response.GetResponseStream())
                        using (var buffer = new MemoryStream())
                        {
                            byte[] chunk = new byte[32768];
                            int size;
                            while ((size = source.Read(chunk, 0, chunk.Length)) != 0)
                            {
                                if (size + buffer.Length > limit) throw Failure(0);
                                buffer.Write(chunk, 0, size);
                            }
                            if (response.ContentLength >= 0 && buffer.Length != response.ContentLength) throw Failure(0);
                            return new DriveReply(status, buffer.ToArray(), response.Headers["ETag"], response.Headers["Content-Range"]);
                        }
                    }
                }
                catch (WebException e)
                {
                    int status = 0;
                    using (var response = e.Response as HttpWebResponse) { if (response != null) status = (int)response.StatusCode; }
                    if (status == 401)
                    {
                        account.InvalidateToken(token);
                        if (method == "GET" && attempt == 0) continue;
                    }
                    throw Failure(status);
                }
            }
        }
    }

    internal sealed class DriveSession : IDisposable
    {
        private readonly string page;
        private DriveAccount folderAccount, fileAccount, loginAccount;
        private DriveFolder folder;
        private DriveNotebook notebook;
        private Thread login;
        private volatile string fileError = "", folderError = "";
        private bool SigningIn { get { return login != null && login.IsAlive; } }
        internal DriveSession(string pagePath) { page = pagePath; }

        internal byte[] Handle(string raw)
        {
            var result = new JsonObject();
            try
            {
                var json = UpdateFiles.Json(65535);
                json.RecursionLimit = 8;
                var request = json.Deserialize<JsonObject>(raw);
                var id = request["id"] as string;
                var args = request["args"] as JsonObject;
                if (id == null || !Regex.IsMatch(id, @"\Aw[0-9]{1,16}\z") || args == null) throw new InvalidOperationException();
                result["id"] = id;
                result["result"] = Dispatch(request["method"] as string, args);
                result["ok"] = true;
                return Encoding.UTF8.GetBytes(UpdateFiles.Json(32 * 1024 * 1024).Serialize(result));
            }
            catch (Exception e)
            {
                var issue = e as DriveError;
                result.Remove("result");
                result["ok"] = false;
                result["error"] = new JsonObject {
                    {"name", issue == null ? "OperationError" : issue.Name},
                    {"message", issue == null ? "The Google Drive request could not finish. Your local notes are kept. Check the connection and try again." : issue.Message}
                };
                return Encoding.UTF8.GetBytes(UpdateFiles.Json(65535).Serialize(result));
            }
        }
        private object Status()
        {
            bool busy = SigningIn;
            bool folderBusy = busy && loginAccount == folderAccount, fileBusy = busy && loginAccount == fileAccount;
            bool folderReady = !folderBusy && folderAccount.Connected;
            return new JsonObject {
                {"configured", fileAccount.Configured}, {"connected", !fileBusy && fileAccount.Connected},
                {"authPending", fileBusy}, {"error", fileError},
                {"folderConfigured", folderAccount.Configured}, {"folderConnected", folderReady},
                {"folderTreeId", folderReady ? folderAccount.FolderId ?? "" : ""},
                {"folderAuthPending", folderBusy}, {"folderError", folderError}
            };
        }
        private object Dispatch(string method, JsonObject args)
        {
            if (folderAccount == null)
            {
                ServicePointManager.SecurityProtocol |= (SecurityProtocolType)3072;
                folderAccount = new DriveAccount(page);
                fileAccount = new DriveAccount(page, true);
            }
            if (method == "google.status") return Status();
            if (String.IsNullOrEmpty(method) || !method.StartsWith("google.", StringComparison.Ordinal))
                throw new DriveError("NotSupportedError", "Unknown Google Drive operation.");
            // Never route a file-mode call through an existing full Drive grant.
            bool isFolder = method.StartsWith("google.folder.", StringComparison.Ordinal);
            DriveAccount account = isFolder ? folderAccount : fileAccount;
            if (method == "google.folder.cancelSignIn" || method == "google.cancelSignIn")
            {
                if (loginAccount == account) Cancel();
                return Status();
            }
            if (method == "google.signOut")
            {
                Cancel();
                if (SigningIn) throw new DriveError("InvalidStateError", "Wait for Google sign-in to close and try again.");
                ResetFolder(); ResetNotebook();
                try { fileAccount.SignOut(); } finally { folderAccount.SignOut(); }
                folderError = fileError = "";
                return Status();
            }
            if (SigningIn && (account == loginAccount || method == "google.folder.configure" ||
                method == "google.signIn" || method == "google.folder.signIn"))
                throw new DriveError("InvalidStateError", "Finish signing in to Google Drive first.");
            if (method == "google.folder.configure")
            {
                if (fileAccount.Connected || folderAccount.Connected)
                    throw new DriveError("InvalidStateError", "Disconnect Google Drive before changing the desktop client.");
                account.Configure(PickClient());
                folderError = fileError = "";
                return Status();
            }
            if (method == "google.folder.signIn" || method == "google.signIn")
            {
                if (!account.Configured) throw new DriveError("InvalidStateError", "This build does not include Google sign-in. Use a configured Windows build of Z Note.");
                if (account.Connected) return Status();
                if (isFolder) { ResetFolder(); folderError = ""; }
                else { ResetNotebook(); fileError = ""; }
                loginAccount = account;
                login = new Thread(delegate() {
                    string error = "";
                    try { account.SignIn(); }
                    catch (DriveError e) { error = e.Message; }
                    catch (Exception) { error = "Google sign-in could not finish. Check the connection and try again."; }
                    if (isFolder) folderError = error;
                    else fileError = error;
                }) { IsBackground = true };
                login.Start();
                return new JsonObject { {"pending", true} };
            }
            if (!account.Connected) throw new DriveError("NotAllowedError", "Sign in to Google Drive first.");
            if (!isFolder)
            {
                if (notebook == null) notebook = new DriveNotebook(fileAccount);
                return notebook.Handle(method, args);
            }
            if (folder == null) folder = new DriveFolder(account);
            return folder.Handle(method, args);
        }
        private static string PickClient()
        {
            // A file path supplied by a WebSocket message is never accepted.
            string path = null;
            var pickerThread = new Thread(delegate() {
                try
                {
                    using (var picker = new OpenFileDialog { Title = "Z Note — select Google Desktop OAuth client JSON",
                        Filter = "Google Desktop OAuth client (*.json)|*.json", CheckFileExists = true, RestoreDirectory = true })
                        if (picker.ShowDialog() == DialogResult.OK) path = picker.FileName;
                }
                catch (Exception) { path = null; }
            });
            pickerThread.SetApartmentState(ApartmentState.STA);
            pickerThread.IsBackground = true;
            pickerThread.Start();
            pickerThread.Join();
            if (path == null) throw new DriveError("AbortError", "Desktop setup cancelled.");
            return path;
        }
        private void Cancel()
        {
            for (int i = 0; i < 40 && SigningIn; i++)
            {
                loginAccount.CancelSignIn();
                if (login.Join(50)) break;
            }
        }
        private void ResetFolder() { if (folder != null) { folder.Dispose(); folder = null; } }
        private void ResetNotebook() { if (notebook != null) { notebook.Dispose(); notebook = null; } }
        public void Dispose()
        {
            Cancel(); ResetFolder(); ResetNotebook();
            if (fileAccount != null) fileAccount.Dispose();
            if (folderAccount != null) folderAccount.Dispose();
        }
    }
}

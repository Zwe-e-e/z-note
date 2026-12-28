// Windows desktop OAuth. Only the native Drive client sees bearer tokens.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

namespace ZNote.NativeHost
{
    internal sealed partial class DriveAccount : IDisposable
    {
        private const string AuthorizeUrl = "https://accounts.google.com/o/oauth2/v2/auth";
        private const string TokenUrl = "https://oauth2.googleapis.com/token";
        private const string Scope = "https://www.googleapis.com/auth/drive";
        private const string FileScope = Scope + ".file";
        private const int MaxBytes = 65536;
        private static readonly string[] Sections = { "pages", "images", "deleted" };
        private readonly string configPath, accountPath, publicClientId;
        private readonly bool fileOnly;
        private readonly object gate = new object(), refreshGate = new object();
        private readonly CancellationTokenSource lifetime = new CancellationTokenSource();
        private CancellationTokenSource signIn;
        private string access, accessRevision;
        private DateTime expires;
        private bool disposed;

        internal DriveAccount(string page) : this(page, false) { }
        internal DriveAccount(string page, bool fileOnly) : this(page, Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Z Note", "Google Drive"),
            fileOnly, BuiltInClientId()) { }

        private DriveAccount(string page, string storage, bool fileOnly = false, string publicClientId = null)
        {
            this.fileOnly = fileOnly;
            this.publicClientId = publicClientId;
            configPath = Path.Combine(storage, "desktop-client.bin");
            byte[] key = Encoding.UTF8.GetBytes(Path.GetFullPath(page).ToUpperInvariant());
            // Keep the original folder account filename and DPAPI entropy. A
            // drive.file session must never reuse or replace a full Drive grant.
            using (SHA256 sha = SHA256.Create())
                accountPath = Path.Combine(storage, BitConverter.ToString(sha.ComputeHash(key)).Replace("-", "") +
                    (fileOnly ? ".file.bin" : ".bin"));
        }

        private static DriveError Login()
        { return new DriveError("NotAllowedError", "Sign in to Google Drive and allow access to the requested notebook."); }
        private static DriveError StorageError()
        { return new DriveError("NotAllowedError", "Windows could not read or save the protected Google Drive connection."); }
        private static DriveError Cancelled()
        { return new DriveError("AbortError", "Google sign-in was cancelled."); }
        private static DriveError Changed()
        { return new DriveError("InvalidStateError", "The Google Drive connection changed. Check the connected notebook and try again."); }
        private static DriveError InvalidConfig()
        { return new DriveError("DataError", "Choose the original Google Desktop app client JSON from a local folder outside OneDrive."); }

        private sealed class Client
        {
            public string Id { get; set; }
            public string Secret { get; set; }
        }
        private sealed class Account
        {
            public string ClientId { get; set; }
            public string Refresh { get; set; }
            public string Folder { get; set; }
            public Dictionary<string, string> Dirs { get; set; }
            public string Revision { get; set; }
        }

        private static JavaScriptSerializer Json()
        { return new JavaScriptSerializer { RecursionLimit = 12, MaxJsonLength = MaxBytes }; }
        private static string Text(Dictionary<string, object> obj, string key)
        { object value; return obj != null && obj.TryGetValue(key, out value) ? value as string : null; }
        private static bool Printable(string value)
        { return value != null && Regex.IsMatch(value, @"\A[!-~]{1,8192}\z"); }
        private static byte[] ReadBounded(Stream stream)
        {
            using (MemoryStream result = new MemoryStream())
            {
                byte[] buffer = new byte[4096];
                int read;
                while ((read = stream.Read(buffer, 0, buffer.Length)) != 0)
                {
                    if (result.Length + read > MaxBytes) throw new InvalidDataException();
                    result.Write(buffer, 0, read);
                }
                return result.ToArray();
            }
        }

        // Bind each protected record to its purpose and installation. Write only
        // ciphertext, even to the temporary file. Never persist access tokens.
        private static byte[] Entropy(string path)
        { return Encoding.UTF8.GetBytes("Z Note Google Drive v1/" + Path.GetFileName(path)); }
        private static T Read<T>(string path) where T : class
        {
            try
            {
                byte[] encrypted;
                using (FileStream input = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete))
                    encrypted = ReadBounded(input);
                byte[] data = ProtectedData.Unprotect(encrypted, Entropy(path), DataProtectionScope.CurrentUser);
                try
                {
                    T result = Json().Deserialize<T>(Encoding.UTF8.GetString(data));
                    if (result == null) throw StorageError();
                    return result;
                }
                finally { Array.Clear(data, 0, data.Length); }
            }
            catch (FileNotFoundException) { return null; }
            catch (DirectoryNotFoundException) { return null; }
            catch (Exception) { throw StorageError(); }
        }

        private static void Write(string path, object value)
        {
            string folder = Path.GetDirectoryName(path);
            string temp = Path.Combine(folder, Guid.NewGuid().ToString("N") + ".tmp");
            try
            {
                Directory.CreateDirectory(folder);
                byte[] data = Encoding.UTF8.GetBytes(Json().Serialize(value));
                byte[] protectedBytes;
                try { protectedBytes = ProtectedData.Protect(data, Entropy(path), DataProtectionScope.CurrentUser); }
                finally { Array.Clear(data, 0, data.Length); }
                using (FileStream output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                { output.Write(protectedBytes, 0, protectedBytes.Length); output.Flush(true); }
                if (File.Exists(path)) File.Replace(temp, path, null);
                else File.Move(temp, path);
            }
            catch (Exception) { throw StorageError(); }
            finally { try { File.Delete(temp); } catch (Exception) { } }
        }

        // Different launches can open the same portable installation. Serialize
        // brief disk mutations only, never the browser or network round trip.
        private static void Mutate(Action action)
        {
            try
            {
                using (Mutex mutex = new Mutex(false, @"Local\ZNote-GoogleDrive-Storage"))
                {
                    try { if (!mutex.WaitOne(5000)) throw StorageError(); }
                    catch (AbandonedMutexException) { }
                    try { action(); }
                    finally { mutex.ReleaseMutex(); }
                }
            }
            catch (DriveError) { throw; }
            catch (Exception) { throw StorageError(); }
        }

        // Import is only called by the native provisioning path. The JSON cannot
        // supply a network endpoint, callback, or arbitrary browser command.
        internal void Configure(string path)
        {
            string id, secret;
            try
            {
                if (String.IsNullOrEmpty(path) || !Regex.IsMatch(path, @"\A[A-Za-z]:[\\/]") ||
                    path.IndexOf(':', 2) >= 0) throw InvalidConfig();
                path = Path.GetFullPath(path);
                if (!String.Equals(Path.GetExtension(path), ".json", StringComparison.OrdinalIgnoreCase) ||
                    new DriveInfo(Path.GetPathRoot(path)).DriveType != DriveType.Fixed) throw InvalidConfig();
                foreach (string key in new string[] { "OneDrive", "OneDriveConsumer", "OneDriveCommercial" })
                {
                    string root = Environment.GetEnvironmentVariable(key);
                    if (!String.IsNullOrEmpty(root) && path.StartsWith(Path.GetFullPath(root).TrimEnd('\\') + "\\",
                        StringComparison.OrdinalIgnoreCase)) throw InvalidConfig();
                }
                for (string part = path; !String.IsNullOrEmpty(part); part = Path.GetDirectoryName(part))
                    if (Path.GetFileName(part).StartsWith("OneDrive", StringComparison.OrdinalIgnoreCase) ||
                        (File.GetAttributes(part) & FileAttributes.ReparsePoint) != 0) throw InvalidConfig();
                Dictionary<string, object> file;
                using (FileStream input = File.OpenRead(path))
                    file = Json().DeserializeObject(new UTF8Encoding(false, true).GetString(ReadBounded(input)).TrimStart('\uFEFF'))
                        as Dictionary<string, object>;
                object value;
                if (file == null || file.ContainsKey("web") || !file.TryGetValue("installed", out value)) throw InvalidConfig();
                Dictionary<string, object> installed = value as Dictionary<string, object>;
                id = Text(installed, "client_id");
                secret = Text(installed, "client_secret");
                string auth = Text(installed, "auth_uri");
                if (Text(installed, "token_uri") != TokenUrl ||
                    (auth != AuthorizeUrl && auth != "https://accounts.google.com/o/oauth2/auth") ||
                    !installed.TryGetValue("redirect_uris", out value)) throw InvalidConfig();
                object[] redirects = value as object[];
                if (redirects == null || Array.IndexOf(redirects, "http://localhost") < 0) throw InvalidConfig();
            }
            catch (Exception) { throw InvalidConfig(); }
            ConfigureClient(id, secret);
        }

        private static bool ValidClientId(string id)
        { return id != null && Regex.IsMatch(id, @"\A[0-9]{1,30}-[A-Za-z0-9_-]{1,200}\.apps\.googleusercontent\.com\z"); }

        // The build can include a public desktop ID. Preserve v2.9 folder
        // accounts and custom clients. Use the same ID-only flow on the
        // publisher's PC as on a fresh PC for the new per-file connection.
        private static string BuiltInClientId()
        {
            using (Stream input = typeof(DriveAccount).Assembly.GetManifestResourceStream("ZNote.GoogleClientId"))
            {
                if (input == null) return null;
                string id = Encoding.ASCII.GetString(ReadBounded(input));
                return ValidClientId(id) ? id : null;
            }
        }

        private Client CurrentClient()
        {
            Client local = Read<Client>(configPath);
            if (fileOnly && ValidClientId(publicClientId) && (local == null || local.Id == publicClientId))
                return new Client { Id = publicClientId };
            if (local != null) return local;
            return ValidClientId(publicClientId) ? new Client { Id = publicClientId } : null;
        }

        internal void ConfigureClient(string id, string secret)
        {
            if (!ValidClientId(id) || !Printable(secret) || secret.Length > 512)
                throw new DriveError("DataError", "Check the Google Desktop client ID and secret.");
            Client client = new Client { Id = id, Secret = secret };
            lock (gate)
            {
                if (disposed || signIn != null) throw Changed();
                Mutate(delegate { Write(configPath, client); });
                access = null;
            }
        }

        private Account Current() { return Read<Account>(accountPath) ?? new Account(); }
        private static bool Authorized(Account account, Client client)
        { return client != null && account.ClientId == client.Id && Printable(account.Refresh); }
        internal bool Configured { get { return CurrentClient() != null; } }
        internal bool Connected
        {
            get { lock (gate) return !disposed && signIn == null && Authorized(Current(), CurrentClient()); }
        }
        internal string FolderId { get { return Current().Folder; } }
        internal Dictionary<string, string> Directories
        { get { return Current().Dirs ?? new Dictionary<string, string>(); } }

        internal void Select(string id, Dictionary<string, string> dirs)
        {
            if (fileOnly || dirs == null || dirs.Count != Sections.Length || !ValidId(id)) throw Changed();
            HashSet<string> unique = new HashSet<string> { id };
            Dictionary<string, string> copy = new Dictionary<string, string>();
            foreach (string name in Sections)
            {
                string dir;
                if (!dirs.TryGetValue(name, out dir) || !ValidId(dir) || !unique.Add(dir)) throw Changed();
                copy.Add(name, dir);
            }
            lock (gate)
            {
                if (disposed || signIn != null) throw Changed();
                Mutate(delegate {
                    Account saved = Current();
                    if (!Authorized(saved, CurrentClient())) throw Login();
                    if (saved.Folder != null)
                    {
                        if (saved.Folder != id || saved.Dirs == null) throw Changed();
                        foreach (string name in Sections)
                            if (!saved.Dirs.ContainsKey(name) || saved.Dirs[name] != copy[name]) throw Changed();
                        return;
                    }
                    saved.Folder = id;
                    saved.Dirs = copy;
                    Write(accountPath, saved);
                });
            }
        }
        private static bool ValidId(string id)
        { return id != null && Regex.IsMatch(id, @"\A[A-Za-z0-9_-]{1,256}\z"); }

        private static string Base64Url(byte[] bytes)
        { return Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_'); }
        private static string RandomValue()
        {
            byte[] bytes = new byte[32];
            using (RandomNumberGenerator random = RandomNumberGenerator.Create()) random.GetBytes(bytes);
            return Base64Url(bytes);
        }
        private static string Form(params string[] pairs)
        {
            List<string> parts = new List<string>();
            for (int i = 0; i < pairs.Length; i += 2) parts.Add(pairs[i] + "=" + Uri.EscapeDataString(pairs[i + 1]));
            return String.Join("&", parts);
        }
        private static string Challenge(string verifier)
        {
            using (SHA256 sha = SHA256.Create())
                return Base64Url(sha.ComputeHash(Encoding.ASCII.GetBytes(verifier)));
        }

        // An explicitly granted scope must correspond to this connection. In
        // particular a file-only connection cannot accept a combined grant.
        private static bool AcceptsScope(string scope, bool fileOnly)
        {
            if (String.IsNullOrEmpty(scope)) return false;
            HashSet<string> granted = new HashSet<string>(scope.Split(new char[] { ' ' }, StringSplitOptions.RemoveEmptyEntries));
            if (fileOnly) return granted.Count == 1 && granted.Contains(FileScope);
            return granted.Contains(Scope) && granted.IsSubsetOf(new string[] { Scope, FileScope });
        }

        // Accept only a single GET on the exact bound authority and path. Ignore
        // probes (including favicons) without consuming the real sign-in attempt.
        private static string Callback(string headers, string authority, string state, bool fileOnly = false)
        {
            string[] lines = headers.Split(new string[] { "\r\n" }, StringSplitOptions.None);
            string[] request = lines[0].Split(' ');
            if (request.Length != 3 || request[0] != "GET" || request[2] != "HTTP/1.1" ||
                !request[1].StartsWith("/?", StringComparison.Ordinal) || request[1].Contains("#")) return null;
            bool host = false;
            foreach (string line in lines)
            {
                if (!line.StartsWith("Host:", StringComparison.OrdinalIgnoreCase)) continue;
                if (host || line.Substring(5).Trim() != authority) return null;
                host = true;
            }
            if (!host) return null;
            Dictionary<string, string> query = new Dictionary<string, string>();
            foreach (string pair in request[1].Substring(2).Split('&'))
            {
                int equals = pair.IndexOf('=');
                if (equals <= 0) return null;
                string name = Uri.UnescapeDataString(pair.Substring(0, equals));
                if (query.ContainsKey(name)) return null;
                query.Add(name, Uri.UnescapeDataString(pair.Substring(equals + 1).Replace('+', ' ')));
            }
            string actual, code, scope;
            if (!query.TryGetValue("state", out actual) || state != actual) return null;
            if (query.ContainsKey("error")) return "";
            if (query.TryGetValue("scope", out scope) && !AcceptsScope(scope, fileOnly)) return "";
            return query.TryGetValue("code", out code) && Printable(code) ? code : null;
        }

        private static string Receive(TcpClient client, string authority, string state, CancellationToken cancel, bool fileOnly = false)
        {
            using (cancel.Register(client.Close))
            using (NetworkStream stream = client.GetStream())
            {
                Stopwatch clock = Stopwatch.StartNew();
                StringBuilder headers = new StringBuilder();
                while (headers.Length < 16384)
                {
                    int remaining = 2500 - (int)clock.ElapsedMilliseconds;
                    if (remaining <= 0) return null;
                    stream.ReadTimeout = remaining;
                    int b = stream.ReadByte();
                    if (b < 0 || b > 127) return null;
                    headers.Append((char)b);
                    int n = headers.Length;
                    if (n < 4 || b != '\n' || headers[n - 2] != '\r' || headers[n - 3] != '\n' || headers[n - 4] != '\r') continue;
                    string result = Callback(headers.ToString(), authority, state, fileOnly);
                    string reply = result == null ? "400 Bad Request" : "200 OK";
                    string message = result == null ? "Invalid sign-in request." :
                        "Return to Z Note to check Google sign-in. You can close this tab.";
                    byte[] response = Encoding.ASCII.GetBytes("HTTP/1.1 " + reply + "\r\nConnection: close\r\n" +
                        "Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'\r\n" +
                        "Content-Type: text/plain; charset=utf-8\r\nContent-Length: " + message.Length + "\r\n\r\n" + message);
                    stream.WriteTimeout = 1000;
                    try { stream.Write(response, 0, response.Length); } catch (IOException) { }
                    return result;
                }
                return null;
            }
        }

        private string AuthorizationUrl(Client client, string redirect, string state, string verifier)
        {
            return AuthorizeUrl + "?" + Form("response_type", "code", "client_id", client.Id, "redirect_uri", redirect,
                "scope", fileOnly ? FileScope : Scope, "state", state, "access_type", "offline", "prompt", "consent select_account",
                "code_challenge", Challenge(verifier), "code_challenge_method", "S256");
        }

        private string Authorize(Client client, CancellationToken cancel)
        {
            string state = RandomValue(), verifier = RandomValue();
            TcpListener listener = new TcpListener(IPAddress.Loopback, 0);
            listener.ExclusiveAddressUse = true;
            try
            {
                listener.Start(4);
                string authority = "127.0.0.1:" + ((IPEndPoint)listener.LocalEndpoint).Port.ToString(CultureInfo.InvariantCulture);
                string redirect = "http://" + authority + "/";
                string url = AuthorizationUrl(client, redirect, state, verifier);
                cancel.ThrowIfCancellationRequested();
                using (Process browser = Process.Start(new ProcessStartInfo(url) { UseShellExecute = true })) { }
                Stopwatch elapsed = Stopwatch.StartNew();
                while (elapsed.Elapsed < TimeSpan.FromMinutes(10))
                {
                    cancel.ThrowIfCancellationRequested();
                    if (!listener.Pending()) { cancel.WaitHandle.WaitOne(100); continue; }
                    string code;
                    using (TcpClient incoming = listener.AcceptTcpClient())
                    {
                        try { code = Receive(incoming, authority, state, cancel, fileOnly); }
                        catch (IOException) { continue; }
                        catch (SocketException) { continue; }
                    }
                    if (code == null) continue;
                    if (code.Length == 0) throw Login();
                    return Form("grant_type", "authorization_code", "code", code, "redirect_uri", redirect, "code_verifier", verifier);
                }
                throw new DriveError("TimeoutError", "Google sign-in expired. Try again.");
            }
            finally { listener.Stop(); }
        }

        private sealed class Tokens
        {
            internal string Access, Refresh;
            internal DateTime Expires;
            internal bool FileOnly;
        }

        private static Tokens ParseTokens(Dictionary<string, object> data, string prior, bool fileOnly)
        {
            string accessToken = Text(data, "access_token"), refreshToken = Text(data, "refresh_token");
            object seconds;
            if (!Printable(accessToken) || !String.Equals(Text(data, "token_type"), "Bearer", StringComparison.OrdinalIgnoreCase) ||
                !data.TryGetValue("expires_in", out seconds) || !(seconds is int) || (int)seconds <= 0) throw Login();
            // Per OAuth, omission means the requested scope is unchanged. Check
            // an explicit grant on every exchange, including token refresh.
            if (data.ContainsKey("scope") && !AcceptsScope(Text(data, "scope"), fileOnly))
            {
                if (fileOnly)
                    throw new DriveError("NotAllowedError", "Google returned different permissions. Z Note needs only file access for this notebook.");
                throw Login();
            }
            if (!data.ContainsKey("refresh_token")) refreshToken = prior;
            if (!Printable(refreshToken)) throw Login();
            return new Tokens { Access = accessToken, Refresh = refreshToken, FileOnly = fileOnly,
                Expires = DateTime.UtcNow.AddSeconds(Math.Min(86400, (int)seconds)) };
        }

        // A null result exclusively denotes a revoked or expired refresh token.
        private static Tokens ReadTokenReply(int status, Stream input, string prior, bool fileOnly, bool publicClient)
        {
            if (status != 200 && status != 400 && status != 401) throw new IOException();
            var data = Json().DeserializeObject(Encoding.UTF8.GetString(ReadBounded(input))) as Dictionary<string, object>;
            if (status == 200) return ParseTokens(data, prior, fileOnly);
            string error = Text(data, "error");
            if (prior != null && error == "invalid_grant") return null;
            if (publicClient)
            {
                string description = Text(data, "error_description") ?? "";
                if (description.IndexOf("client_secret", StringComparison.OrdinalIgnoreCase) >= 0 ||
                    description.IndexOf("client secret", StringComparison.OrdinalIgnoreCase) >= 0)
                    throw new DriveError("NotSupportedError", "Google requires a client secret for this Windows sign-in. Contact the Z Note publisher for an updated build. Your local notes are safe.");
                if (error == "invalid_client" || error == "unauthorized_client")
                    throw new DriveError("NotSupportedError", "Google rejected this Windows app's sign-in configuration. Contact the Z Note publisher for an updated build.");
            }
            throw Login();
        }

        private static string TokenForm(Client client, string grant)
        {
            string fields = Form("client_id", client.Id);
            if (!String.IsNullOrEmpty(client.Secret)) fields += "&" + Form("client_secret", client.Secret);
            return fields + "&" + grant;
        }

        private Tokens Exchange(Client client, string grant, string prior, CancellationToken cancel)
        {
            if (cancel.IsCancellationRequested) throw Cancelled();
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            HttpWebRequest request = (HttpWebRequest)WebRequest.Create(TokenUrl);
            request.Method = "POST";
            request.AllowAutoRedirect = false;
            request.CachePolicy = new System.Net.Cache.RequestCachePolicy(System.Net.Cache.RequestCacheLevel.NoCacheNoStore);
            request.Timeout = request.ReadWriteTimeout = 30000;
            request.ContentType = "application/x-www-form-urlencoded";
            byte[] body = Encoding.ASCII.GetBytes(TokenForm(client, grant));
            request.ContentLength = body.Length;
            try
            {
                using (var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancel))
                using (deadline.Token.Register(request.Abort))
                {
                    deadline.CancelAfter(request.Timeout);
                    using (Stream output = request.GetRequestStream()) output.Write(body, 0, body.Length);
                    HttpWebResponse response;
                    try { response = (HttpWebResponse)request.GetResponse(); }
                    catch (WebException error)
                    {
                        response = error.Response as HttpWebResponse;
                        if (response == null) throw;
                    }
                    using (response)
                    using (Stream input = response.GetResponseStream())
                        return ReadTokenReply((int)response.StatusCode, input, prior, fileOnly, String.IsNullOrEmpty(client.Secret));
                }
            }
            catch (DriveError) { throw; }
            catch (Exception)
            {
                if (cancel.IsCancellationRequested) throw Cancelled();
                throw new DriveError("NetworkError", "Google could not confirm sign-in. Check your connection and try again.");
            }
            finally { Array.Clear(body, 0, body.Length); }
        }

        private void Install(Client client, Account before, Tokens tokens)
        {
            if (tokens != null && tokens.FileOnly != fileOnly) throw Changed();
            Mutate(delegate {
                Account saved = Current();
                Client current = CurrentClient();
                if (current == null || current.Id != client.Id || current.Secret != client.Secret ||
                    saved.Revision != before.Revision) throw Changed();
                // Retain the exact selected folder through reauthorization. Only
                // an explicit disconnect permits switching to a different tree.
                string refresh = tokens == null ? null : tokens.Refresh;
                if (refresh != saved.Refresh || saved.ClientId != client.Id)
                {
                    saved.ClientId = client.Id;
                    saved.Refresh = refresh;
                    saved.Revision = Guid.NewGuid().ToString("N");
                    Write(accountPath, saved);
                }
                accessRevision = saved.Revision;
                access = tokens == null ? null : tokens.Access;
                if (tokens != null) expires = tokens.Expires;
            });
            if (tokens == null) throw Login();
        }

        internal void SignIn()
        {
            Client client;
            Account saved;
            CancellationTokenSource operation;
            lock (gate)
            {
                if (disposed || signIn != null) throw Changed();
                client = CurrentClient();
                if (client == null) throw new DriveError("NotSupportedError", "This Windows build does not include Google sign-in. Install a Z Note build with Google Drive support.");
                saved = Current();
                if (Authorized(saved, client)) throw Changed();
                signIn = operation = new CancellationTokenSource();
            }
            try
            {
                string grant = Authorize(client, operation.Token);
                Tokens tokens = Exchange(client, grant, null, operation.Token);
                lock (gate)
                {
                    if (disposed || operation.IsCancellationRequested) throw Cancelled();
                    Install(client, saved, tokens);
                }
            }
            catch (DriveError) { throw; }
            catch (Exception)
            {
                if (operation.IsCancellationRequested) throw Cancelled();
                throw new DriveError("InvalidStateError", "Windows could not complete Google sign-in. Check your default browser and try again.");
            }
            finally
            {
                lock (gate) { signIn = null; operation.Dispose(); }
            }
        }

        internal string Token()
        {
            lock (refreshGate)
            {
                Client client;
                Account saved;
                CancellationToken cancel;
                lock (gate)
                {
                    if (disposed || signIn != null) throw Changed();
                    client = CurrentClient();
                    saved = Current();
                    if (!Authorized(saved, client)) throw Login();
                    if (access != null && accessRevision == saved.Revision && expires > DateTime.UtcNow.AddSeconds(90)) return access;
                    cancel = lifetime.Token;
                }
                Tokens tokens = Exchange(client, Form("grant_type", "refresh_token", "refresh_token", saved.Refresh), saved.Refresh, cancel);
                lock (gate)
                {
                    if (disposed || signIn != null) throw Changed();
                    Install(client, saved, tokens);
                    return access;
                }
            }
        }

        internal void InvalidateToken(string token)
        { lock (gate) { if (access == token) access = null; } }
        internal void CancelSignIn()
        { lock (gate) { if (signIn != null) signIn.Cancel(); } }
        internal void SignOut()
        {
            lock (gate)
            {
                if (disposed) throw Changed();
                CancelSignIn();
                access = null;
                Mutate(delegate {
                    try { File.Delete(accountPath); }
                    catch (DirectoryNotFoundException) { }
                });
            }
        }

        public void Dispose()
        {
            lock (gate)
            {
                if (disposed) return;
                disposed = true;
                CancelSignIn();
                access = null;
                lifetime.Cancel();
            }
            lock (refreshGate) lifetime.Dispose();
        }
    }
}

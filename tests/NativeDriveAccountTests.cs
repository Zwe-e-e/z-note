// Compiled only with ZNoteDriveAccount.cs. Exercise private protocol and storage
// code without exposing any credential inspection or test hooks to the host.
using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;

namespace ZNote.NativeHost
{
    internal sealed class DriveError : Exception
    {
        internal readonly string Name;
        internal DriveError(string name, string message) : base(message) { Name = name; }
    }

    internal sealed partial class DriveAccount
    {
        private const string Host = "127.0.0.1:4567";
        private const string Request = "GET /?code=x%2Fy&state=test HTTP/1.1\r\nHost: " + Host + "\r\n\r\n";
        private static int checks;
        private static void Check(bool ok, string name)
        {
            checks++;
            if (!ok) throw new Exception("Failed: " + name);
        }
        private static void Reject(Action action, string expected)
        {
            try { action(); }
            catch (DriveError error)
            {
                Check(error.Name == expected, "Expected " + expected + ", received " + error.Name);
                Check(!error.Message.Contains("SYNTHETIC"), "No credentials in the error message");
                return;
            }
            throw new Exception("Expected " + expected + " but the operation succeeded.");
        }

        // Fail closed even if a future regression causes Token() to miss the cache.
        private sealed class Offline : IWebRequestCreate
        {
            public WebRequest Create(Uri uri) { throw new Exception("No network in OAuth tests."); }
        }

        private static void CallbackChecks()
        {
            // RFC 7636, Appendix B.
            Check(Challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk") ==
                "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", "PKCE S256");
            Check(RandomValue().Length == 43 && RandomValue() != RandomValue(), "Random verifier");
            Check(Form("code", "x+y/z", "scope", "a b") == "code=x%2By%2Fz&scope=a%20b", "Form encoding");
            Check(Callback(Request, Host, "test") == "x/y", "Valid response");
            string limited = Request.Replace("test", "test&scope=" + Uri.EscapeDataString(FileScope));
            string combined = limited.Replace(" HTTP/", "+" + Uri.EscapeDataString(Scope) + " HTTP/");
            Check(Callback(limited, Host, "test", true) == "x/y", "File-only callback");
            Check(Callback(limited, Host, "test") == "", "Folder callback requires Drive scope");
            Check(Callback(combined, Host, "test", true) == "", "File-only callback rejects broader grant");
            Check(Callback(combined, Host, "test") == "x/y", "Folder callback accepts combined Drive scope");
            Check(Callback(Request, Host, "wrong") == null, "Wrong state");
            Check(Callback(Request.Replace("test", "test&state=test"), Host, "test") == null, "Duplicate state");
            Check(Callback(Request.Replace("test", "test&%63ode=ab"), Host, "test") == null, "Duplicate code");
            Check(Callback(Request.Replace("test", "test&error=denied"), Host, "test") == "", "Error dominates code");
            Check(Callback(Request.Replace("/?", "/abc?"), Host, "test") == null, "Wrong path");
            Check(Callback(Request.Replace("GET", "PUT"), Host, "test") == null, "Wrong method");
            Check(Callback(Request, "127.0.0.1:9999", "test") == null, "Wrong port");
            Check(Callback(Request.Replace("Host:", "Host: " + Host + "\r\nHost:"), Host, "test") == null, "Duplicate host");
            Check(Callback(Request.Replace("%2F", "%0A"), Host, "test") == null, "Control character");
            Check(Callback(Request.Replace("test", "test#"), Host, "test") == null, "Fragment");
        }
        private static void LoopbackCheck()
        {
            var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.ExclusiveAddressUse = true;
            listener.Start();
            try
            {
                var endpoint = (IPEndPoint)listener.LocalEndpoint;
                using (var browser = new TcpClient())
                {
                    browser.Connect(endpoint);
                    using (var received = listener.AcceptTcpClient())
                    {
                        NetworkStream stream = browser.GetStream();
                        stream.ReadTimeout = stream.WriteTimeout = 3000;
                        byte[] data = Encoding.ASCII.GetBytes(Request.Replace(Host, endpoint.ToString()));
                        stream.Write(data, 0, data.Length);
                        Check(Receive(received, endpoint.ToString(), "test", CancellationToken.None) == "x/y", "Loopback callback");
                        string response = Encoding.ASCII.GetString(ReadBounded(stream));
                        Check(response.Contains("200 OK") && !response.Contains("code=") && !response.Contains("state=")
                            && response.Contains("Cache-Control: no-store"), "Safe browser response");
                    }
                }
            }
            finally { listener.Stop(); }
        }

        private static Tokens Reply(int status, object values, string prior, bool fileOnly = false, bool publicClient = false)
        {
            using (var input = new MemoryStream(Encoding.UTF8.GetBytes(Json().Serialize(values))))
                return ReadTokenReply(status, input, prior, fileOnly, publicClient);
        }
        private static Tokens TokenChecks()
        {
            var data = new Dictionary<string, object> {
                { "token_type", "Bearer" }, { "access_token", "SYNTHETIC-A" }, { "expires_in", 3600 }, { "scope", Scope }
            };
            Reject(delegate { Reply(200, data, null); }, "NotAllowedError");
            Check(Reply(200, data, "SYNTHETIC-R").Refresh == "SYNTHETIC-R", "Refresh token retained");
            data["refresh_token"] = "SYNTHETIC-R2";
            Tokens tokens = Reply(200, data, "SYNTHETIC-R");
            Check(tokens.Refresh == "SYNTHETIC-R2", "Refresh token rotated");
            data["scope"] = Scope + ".file";
            Reject(delegate { Reply(200, data, null); }, "NotAllowedError");
            data["scope"] = Scope + " invalid";
            Reject(delegate { Reply(200, data, null); }, "NotAllowedError");
            data.Remove("scope");
            Check(Reply(200, data, null).Refresh == "SYNTHETIC-R2", "Scope unchanged if omitted");
            data["expires_in"] = -1;
            Reject(delegate { Reply(200, data, null); }, "NotAllowedError");
            data["expires_in"] = 3600;
            data["access_token"] = "bad\r\nheader";
            Reject(delegate { Reply(200, data, null); }, "NotAllowedError");
            Reject(delegate { Reply(400, new { error = "invalid_grant" }, null); }, "NotAllowedError");
            Reject(delegate { Reply(401, new { error = "invalid_client" }, "SYNTHETIC-R"); }, "NotAllowedError");
            bool rejected = false;
            try { Reply(302, data, "SYNTHETIC-R"); }
            catch (IOException) { rejected = true; }
            Check(rejected, "Redirect rejected");
            return tokens;
        }

        private static void PublicClientChecks(string temp, Tokens folderTokens)
        {
            const string appId = "987654321-SYNTHETIC.apps.googleusercontent.com";
            string page = Path.Combine(temp, "public.html");
            using (var folder = new DriveAccount(page, temp, false, appId))
            using (var files = new DriveAccount(page, temp, true, appId))
            using (var reopened = new DriveAccount(page, temp, true, appId))
            using (var oldBuild = new DriveAccount(page, temp))
            {
                try
                {
                    Check(!oldBuild.Configured && folder.Configured && files.Configured, "Build ID enables both modes");
                    Check(!File.Exists(files.configPath), "No client file provisioned");
                    Check(oldBuild.accountPath == folder.accountPath && files.accountPath != folder.accountPath,
                        "Original folder account retained and limited account isolated");
                    Client client = files.CurrentClient();
                    Check(client.Id == appId && client.Secret == null, "Build ID has no secret");
                    string fileUrl = files.AuthorizationUrl(client, "http://127.0.0.1:1234/", "state", "verifier");
                    string folderUrl = folder.AuthorizationUrl(client, "http://127.0.0.1:1234/", "state", "verifier");
                    Check(fileUrl.Contains("&scope=" + Uri.EscapeDataString(FileScope) + "&") &&
                        fileUrl.Contains("code_challenge_method=S256") && !fileUrl.Contains("client_secret"),
                        "Limited authorization request");
                    Check(folderUrl.Contains("&scope=" + Uri.EscapeDataString(Scope) + "&"), "Full folder request");
                    foreach (string grant in new string[] { "grant_type=authorization_code", "grant_type=refresh_token" })
                        Check(TokenForm(client, grant) == "client_id=" + appId + "&" + grant, "Secret omitted from public request");

                    var grantData = new Dictionary<string, object> {
                        { "token_type", "Bearer" }, { "access_token", "SYNTHETIC-FILE-A" }, { "expires_in", 3600 },
                        { "refresh_token", "SYNTHETIC-FILE-R" }, { "scope", FileScope }
                    };
                    Tokens limited = Reply(200, grantData, null, true, true);
                    Reject(delegate { Reply(200, grantData, null, false, true); }, "NotAllowedError");
                    foreach (string scope in new string[] { Scope, Scope + " " + FileScope, FileScope + " unrelated", "" })
                    {
                        grantData["scope"] = scope;
                        Reject(delegate { Reply(200, grantData, null, true, true); }, "NotAllowedError");
                        Reject(delegate { Reply(200, grantData, limited.Refresh, true, true); }, "NotAllowedError");
                    }
                    Reject(delegate { Reply(400, new { error = "invalid_request", error_description =
                        "client_secret is missing SYNTHETIC" }, null, true, true); }, "NotSupportedError");
                    Reject(delegate { Reply(401, new { error = "invalid_client" }, limited.Refresh, true, true); }, "NotSupportedError");
                    Reject(delegate { files.Install(client, files.Current(), folderTokens); }, "InvalidStateError");
                    Reject(delegate { folder.Install(client, folder.Current(), limited); }, "InvalidStateError");
                    folder.Install(client, folder.Current(), folderTokens);
                    var keys = new Dictionary<string, string> { { "pages", "p" }, { "images", "i" }, { "deleted", "d" } };
                    folder.Select("F", keys);
                    Check(folder.Connected && !files.Connected && files.FolderId == null, "No reuse of existing folder grant");
                    File.Copy(folder.accountPath, files.accountPath);
                    Reject(delegate { files.Current(); }, "NotAllowedError");
                    File.Delete(files.accountPath);
                    files.Install(client, files.Current(), limited);
                    Reject(delegate { files.Select("F", keys); }, "InvalidStateError");
                    Check(reopened.Connected && reopened.Current().Refresh == limited.Refresh &&
                        folder.Current().Refresh == folderTokens.Refresh, "Independent refresh grants");
                    Check(files.Token() == limited.Access && folder.Token() == folderTokens.Access, "Independent access tokens");
                    grantData.Remove("scope");
                    grantData["refresh_token"] = "SYNTHETIC-ROTATED";
                    files.Install(client, files.Current(), Reply(200, grantData, limited.Refresh, true, true));
                    Check(reopened.Current().Refresh == "SYNTHETIC-ROTATED" && folder.Current().Refresh == folderTokens.Refresh,
                        "Limited token rotation leaves folder grant untouched");
                    Tokens revoked = Reply(400, new { error = "invalid_grant" }, "SYNTHETIC-ROTATED", true, true);
                    Reject(delegate { files.Install(client, files.Current(), revoked); }, "NotAllowedError");
                    Check(!files.Connected && folder.Connected && folder.FolderId == "F", "Limited grant revoked independently");
                    files.Install(client, files.Current(), limited);
                    files.SignOut();
                    Check(!reopened.Connected && folder.Connected && folder.FolderId == "F", "Limited sign-out isolated");
                    files.Install(client, files.Current(), limited);
                    folder.SignOut();
                    Check(files.Connected && reopened.Connected && !folder.Connected, "Folder sign-out isolated");
                    oldBuild.ConfigureClient(appId, "SYNTHETIC-SAME-ID");
                    Check(files.CurrentClient().Secret == null && files.Connected &&
                        folder.CurrentClient().Secret == "SYNTHETIC-SAME-ID", "Limited sign-in uses the built-in public ID even on the publisher PC");
                    oldBuild.ConfigureClient("12345678-SYNTHETIC.apps.googleusercontent.com", "SYNTHETIC-SECRET");
                    Client local = files.CurrentClient();
                    Check(local.Id != appId && !files.Connected && folder.CurrentClient().Id == local.Id, "Existing local override wins");
                    Check(TokenForm(local, "grant_type=refresh_token").Contains("&client_secret=SYNTHETIC-SECRET&"),
                        "Local client credentials retained");
                    Check(!files.AuthorizationUrl(local, "http://127.0.0.1:1234/", "state", "verifier").Contains(local.Secret),
                        "Local secret excluded from authorization URL");
                    oldBuild.Install(local, oldBuild.Current(), folderTokens);
                    Check(folder.Connected && folder.Current().Refresh == folderTokens.Refresh, "Existing folder connection reusable");
                }
                finally
                {
                    File.Delete(files.configPath);
                    File.Delete(files.accountPath);
                    File.Delete(folder.accountPath);
                }
            }
        }

        private static void AccountChecks(string temp, Tokens tokens)
        {
            string config = Path.Combine(temp, "client.json"), oneDrive = Path.Combine(temp, "OneDrive - Example");
            string blocked = Path.Combine(oneDrive, "client.json");
            string page = Path.Combine(temp, "test-page.html");
            string json = Json().Serialize(new { installed = new {
                client_id = "12345678-SYNTHETIC.apps.googleusercontent.com", client_secret = "SYNTHETIC-SECRET",
                auth_uri = AuthorizeUrl, token_uri = TokenUrl, redirect_uris = new string[] { "http://localhost" }
            } });
            using (var account = new DriveAccount(page, temp))
            using (var other = new DriveAccount(Path.Combine(temp, "other.html"), temp))
            using (var again = new DriveAccount(page.ToUpperInvariant(), temp))
            {
                try
                {
                    Check(!account.Configured && !account.Connected && account.FolderId == null, "Fresh installation");
                    File.WriteAllText(config, json.Replace("installed", "web"));
                    Reject(delegate { account.Configure(config); }, "DataError");
                    File.WriteAllText(config, json.Replace(TokenUrl, "https://untrusted.invalid/token"));
                    Reject(delegate { account.Configure(config); }, "DataError");
                    File.WriteAllText(config, new string('x', MaxBytes + 1));
                    Reject(delegate { account.Configure(config); }, "DataError");
                    File.WriteAllText(config, json);
                    Directory.CreateDirectory(oneDrive);
                    File.WriteAllText(blocked, json);
                    Reject(delegate { account.Configure(blocked); }, "DataError");
                    account.Configure(config);
                    Check(account.Configured && other.Configured, "Shared desktop client");
                    Check(!Encoding.UTF8.GetString(File.ReadAllBytes(account.configPath)).Contains("SYNTHETIC"), "Encrypted client");
                    Client client = Read<Client>(account.configPath);
                    Check(client.Secret == "SYNTHETIC-SECRET", "DPAPI client round trip");
                    Reject(delegate { account.ConfigureClient("SYNTHETIC", client.Secret); }, "DataError");
                    Reject(delegate { account.ConfigureClient(client.Id, "SYNTHETIC\n"); }, "DataError");
                    account.ConfigureClient(client.Id, "SYNTHETIC-NEW");
                    client = Read<Client>(account.configPath);
                    Check(client.Secret == "SYNTHETIC-NEW", "Direct native client configuration");
                    account.Install(client, account.Current(), tokens);
                    Check(account.Connected && again.Connected && !other.Connected, "Per-installation connection");
                    Check(!Encoding.UTF8.GetString(File.ReadAllBytes(account.accountPath)).Contains("SYNTHETIC"), "Encrypted account");
                    Check(account.Token() == "SYNTHETIC-A" && account.expires > DateTime.UtcNow.AddMinutes(20), "Cached access");
                    Check(again.access == null && again.Current().Refresh == "SYNTHETIC-R2", "Only refresh token persisted");
                    File.Copy(account.accountPath, other.accountPath);
                    Reject(delegate { other.Current(); }, "NotAllowedError");
                    account.InvalidateToken("unrelated");
                    Check(account.access == "SYNTHETIC-A", "Late 401 ignored");
                    account.InvalidateToken("SYNTHETIC-A");
                    Check(account.access == null, "Matching 401 expired");
                    var keys = new Dictionary<string, string> { { "pages", "p" }, { "images", "i" }, { "deleted", "d" } };
                    account.Select("F", keys);
                    again.Select("F", keys);
                    Check(account.FolderId == "F" && again.Directories["pages"] == "p", "Folder selected");
                    keys["pages"] = "q";
                    Reject(delegate { again.Select("F", keys); }, "InvalidStateError");
                    Reject(delegate { again.Select("G", keys); }, "InvalidStateError");
                    Check(again.Directories["pages"] == "p", "Selection immutable");
                    keys["pages"] = "i";
                    Reject(delegate { account.Select("F", keys); }, "InvalidStateError");
                    Tokens revoked = Reply(400, new { error = "invalid_grant" }, "SYNTHETIC-R2");
                    Reject(delegate { account.Install(client, account.Current(), revoked); }, "NotAllowedError");
                    Check(!account.Connected && account.FolderId == "F", "Expired grant retains folder");
                    Account stale = again.Current();
                    account.Install(client, account.Current(), tokens);
                    Check(account.Connected && account.FolderId == "F", "Reauthorization preserves selection");
                    Reject(delegate { again.Install(client, stale, tokens); }, "InvalidStateError");
                    Account beforeLogout = again.Current();
                    account.SignOut();
                    Check(!again.Connected && again.FolderId == null && account.Configured, "Disconnected");
                    Reject(delegate { again.Install(client, beforeLogout, tokens); }, "InvalidStateError");
                    using (var pending = new CancellationTokenSource())
                    {
                        account.signIn = pending;
                        account.CancelSignIn();
                        Check(pending.IsCancellationRequested, "Cancel pending sign-in");
                        Reject(delegate { account.Exchange(client, "", null, pending.Token); }, "AbortError");
                        account.signIn = null;
                    }
                }
                finally
                {
                    File.Delete(config);
                    File.Delete(account.configPath);
                    File.Delete(account.accountPath);
                    File.Delete(other.accountPath);
                    if (Directory.Exists(oneDrive)) { File.Delete(blocked); Directory.Delete(oneDrive); }
                }
            }
        }

        private static void Main(string[] args)
        {
            if (!WebRequest.RegisterPrefix("https://oauth2.googleapis.com/", new Offline())) throw new Exception("Offline test setup failed.");
            CallbackChecks();
            if (args.Length == 1 && args[0] == "--loopback") LoopbackCheck();
            string temp = Path.Combine(Path.GetTempPath(), "ZNoteDriveAccount-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(temp);
            try
            {
                Tokens folderTokens = TokenChecks();
                AccountChecks(temp, folderTokens);
                PublicClientChecks(temp, folderTokens);
            }
            finally { Directory.Delete(temp); }
            Console.WriteLine("Drive account checks passed: " + checks);
        }
    }
}

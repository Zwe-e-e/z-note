// Offline loopback fixture. Only the account and the remote folder are
// synthetic. The host, WebSocket framing and JSON dispatcher are production.
using System;
using System.IO;
using Json = System.Collections.Generic.Dictionary<string, object>;

namespace ZNote.NativeHost
{
    internal sealed class DriveAccount : IDisposable
    {
        internal DriveAccount(string page) { }
        internal readonly bool FileOnly;
        internal DriveAccount(string page, bool fileOnly) { FileOnly = fileOnly; }
        internal bool Configured { get { return true; } }
        internal bool Connected { get; private set; }
        internal string FolderId { get { return Connected && !FileOnly ? "sample" : ""; } }
        internal void SignIn() { Connected = true; }
        internal void SignOut() { Connected = false; }
        internal void CancelSignIn() {}
        internal void Configure(string path) { throw new NotSupportedException(); }
        internal string Token() { throw new NotSupportedException(); }
        internal void InvalidateToken(string token) { throw new NotSupportedException(); }
        public void Dispose() { }
    }

    internal sealed class DriveNotebook : IDisposable
    {
        internal DriveNotebook(DriveAccount account)
        {
            if (!account.FileOnly) throw new Exception("File operation used broad permission");
        }
        internal Json Handle(string method, Json args)
        {
            if (method == "google.list") return new Json { { "files", new string[] { "single" } } };
            if (method == "google.writeChunk")
                return new Json { { "bytes", Convert.FromBase64String((string)args["base64"]).Length } };
            throw new DriveError("DataError", "Unknown limited method");
        }
        public void Dispose() { }
    }

    internal sealed class DriveFolder : IDisposable
    {
        internal DriveFolder(DriveAccount account)
        {
            if (account.FileOnly) throw new Exception("Folder operation used limited permission");
        }
        internal Json Handle(string method, Json args)
        {
            if (method == "google.folder.writeChunk")
                return new Json { { "bytes", Convert.FromBase64String((string)args["base64"]).Length } };
            if (method == "google.folder.scan") return new Json { { "data", new string('x', 130000) } };
            throw new DriveError("DataError", "Unknown method");
        }
        public void Dispose() { }
    }

    internal static class NativeDriveBridge
    {
        private static void Main()
        {
            using (Host host = new Host(Path.Combine(Path.GetTempPath(), "Fixture.html"), true))
            {
                // Captured directly by the child-process test, never written to disk.
                Console.WriteLine(host.Port + " " + host.Token);
                host.Run();
            }
        }
    }
}

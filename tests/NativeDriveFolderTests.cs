using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using Json = System.Collections.Generic.Dictionary<string, object>;
using Strings = System.Collections.Generic.Dictionary<string, string>;

namespace ZNote.NativeHost
{
    // Deliberately exclude the real account from this test binary. Even if the
    // fake transport is bypassed, no credentials or network access are possible.
    internal sealed class DriveAccount : IDisposable
    {
        internal DriveAccount(string path) { }
        internal DriveAccount(string path, bool fileOnly) { }
        internal string FolderId { get; private set; }
        internal Strings Directories { get; private set; }
        internal void Select(string id, Strings dirs)
        {
            if (FolderId != null) throw new Exception("Unexpected account replacement");
            FolderId = id;
            Directories = new Strings(dirs);
        }
        internal string Token() { throw new Exception("Real HTTP is forbidden"); }
        internal void InvalidateToken(string token) { throw new NotSupportedException(); }
        internal bool Configured { get { return false; } }
        internal bool Connected { get { return false; } }
        internal void CancelSignIn() { throw new NotSupportedException(); }
        internal void Configure(string path) { throw new NotSupportedException(); }
        internal void SignIn() { throw new NotSupportedException(); }
        internal void SignOut() { throw new NotSupportedException(); }
        public void Dispose() { }
    }

    internal static class NativeDriveFolderTests
    {
        private const string Files = "/drive/v3/files", Root = "book", Page = "original";
        private const string Version = "9007199254740993", Tag = "\"strong-tag\"";
        private const string Conflict = "InvalidModificationError", Invalid = "DataError", Input = "TypeMismatchError";
        private static readonly CultureInfo Invariant = CultureInfo.InvariantCulture;
        private static readonly Dictionary<string, Json> rows = new Dictionary<string, Json>();
        private static readonly Dictionary<string, byte[]> contents = new Dictionary<string, byte[]>();
        private static bool badRange, race, repeatToken, incomplete, duplicateOnCreate;
        private static int reads, stats, mutations, checks;
        private static DriveFolder folder;
        private static string scanId;

        private static void Check(bool value, string message)
        {
            if (!value) throw new Exception(message);
            ++checks;
        }

        private static Json Call(string method, Json args)
        { return (Json)folder.Handle("google.folder." + method, args); }

        private static void Reject(string method, Json args, string name)
        {
            try { Call(method, args); }
            catch (DriveError e)
            {
                Check(e.Name == name, method + " returned " + e.Name + ", expected " + name);
                return;
            }
            throw new Exception(method + " should have failed with " + name);
        }

        private static Json Args(string section, string name)
        {
            return new Json { { "treeId", Root }, { "scanId", scanId }, { "section", section }, { "name", name } };
        }

        private static Json Scan()
        {
            var result = Call("scan", new Json { { "treeId", Root } });
            scanId = (string)result["scanId"];
            return result;
        }

        private static void Add(string id, string parent, string name, string mime = "application/vnd.google-apps.folder", byte[] bytes = null)
        {
            var row = new Json { { "id", id }, { "parents", new[] { parent } }, { "name", name },
                { "mimeType", mime }, { "trashed", false } };
            if (bytes != null)
            {
                row["version"] = "1";
                row["modifiedTime"] = "2026-10-01T00:00:00.123Z";
                row["size"] = bytes.Length.ToString(Invariant);
                contents[id] = bytes;
            }
            rows[id] = row;
        }

        private static DriveReply Reply(Json data)
        {
            var json = UpdateFiles.Json(1024 * 1024).Serialize(data);
            return new DriveReply(200, Encoding.UTF8.GetBytes(json), Tag, null);
        }

        // Return the notebook directories in two pages, including a harmless
        // desktop file. Exercise the real DriveReply JSON deserializer.
        private static DriveReply List(Strings query)
        {
            var match = Regex.Match(query["q"], @"\Atrashed=false and '([A-Za-z0-9_-]+)' in parents(?: and name='([A-Za-z0-9_. -]+)')?\z");
            Check(match.Success && query["spaces"] == "drive", "Unexpected Drive query");
            string parent = match.Groups[1].Value, name = match.Groups[2].Value;
            if (parent == "root") Check(name == "Z Note notebook", "Discovery must restrict the root name");
            var files = rows.Values.Where(row => !(bool)row["trashed"] && ((string[])row["parents"])[0] == parent
                && (name.Length == 0 || name == (string)row["name"]));
            var result = new Json { { "incompleteSearch", incomplete } };
            if (parent == Root)
            {
                bool next = query.ContainsKey("pageToken");
                if (next) Check(query["pageToken"] == "part-2", "Incorrect pagination token");
                if (!next || repeatToken) result["nextPageToken"] = "part-2";
                files = next ? files.Skip(1) : files.Take(1);
            }
            result["files"] = files.ToArray();
            return Reply(result);
        }

        private static DriveReply Media(string id, Strings headers, int limit)
        {
            ++reads;
            Check(headers["If-Match"] == Tag && headers["Accept-Encoding"] == "identity", "Expected conditional raw media");
            string range = headers["Range"].Substring("bytes=".Length);
            var parts = range.Split('-');
            int start = Int32.Parse(parts[0], Invariant), end = Int32.Parse(parts[1], Invariant);
            Check(limit == end - start + 1 && limit <= 4194304, "Unbounded or inconsistent media request");
            var bytes = new byte[limit];
            Buffer.BlockCopy(contents[id], start, bytes, 0, limit);
            if (race) rows[id]["version"] = "9007199254740994";
            return new DriveReply(206, bytes, null, "bytes " + range + "/" + (badRange ? "1" : rows[id]["size"]));
        }

        private static DriveReply Create(Strings headers, byte[] body)
        {
            const string prefix = "multipart/related; boundary=";
            Check(headers["Content-Type"].StartsWith(prefix, StringComparison.Ordinal), "Create must use multipart");
            string boundary = headers["Content-Type"].Substring(prefix.Length);
            string head = "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n";
            string tail = "\r\n--" + boundary + "--\r\n";
            // ASCII preserves byte offsets, including non-ASCII media bytes.
            string text = Encoding.ASCII.GetString(body);
            Check(text.StartsWith(head, StringComparison.Ordinal) && text.EndsWith(tail, StringComparison.Ordinal), "Malformed multipart body");
            int end = text.IndexOf("\r\n", head.Length, StringComparison.Ordinal);
            Json metadata = UpdateFiles.Json(2048).Deserialize<Json>(text.Substring(head.Length, end - head.Length));
            string name = (string)metadata["name"], mime = (string)metadata["mimeType"];
            string parent = (string)((IList)metadata["parents"])[0];
            string part = "\r\n--" + boundary + "\r\nContent-Type: " + mime + "\r\n\r\n";
            Check(text.IndexOf(part, end, StringComparison.Ordinal) == end, "Missing media header");
            byte[] bytes = new byte[body.Length - end - part.Length - tail.Length];
            Buffer.BlockCopy(body, end + part.Length, bytes, 0, bytes.Length);
            string id = "new-" + mutations;
            Add(id, parent, name, mime, bytes);
            if (duplicateOnCreate) Add("raced-copy", parent, name, mime, bytes);
            return Reply(rows[id]);
        }

        private static DriveReply Send(DriveAccount account, string method, string path, Strings query, Strings headers, byte[] body, int limit)
        {
            if (method == "GET" && path == Files) return List(query);
            if (method == "GET" && path.StartsWith(Files + "/", StringComparison.Ordinal))
            {
                string key = path.Substring(Files.Length + 1);
                if (query.ContainsKey("alt")) return Media(key, headers, limit);
                ++stats;
                return Reply(rows[key]);
            }
            ++mutations;
            if (method == "POST" && path == "/upload" + Files && query["uploadType"] == "multipart") return Create(headers, body);
            Check(method == "PATCH" && headers["If-Match"] == Tag, "Expected a conditional PATCH");
            string id = path.Substring(path.LastIndexOf('/') + 1);
            if (path == Files + "/" + id)
            {
                Check(Encoding.UTF8.GetString(body) == "{\"trashed\":true}", "Only trash metadata can be changed");
                rows[id]["trashed"] = true;
                return Reply(new Json { { "id", id }, { "trashed", true } });
            }
            Check(path == "/upload" + Files + "/" + id && query["uploadType"] == "media", "Wrong update endpoint");
            Check(headers["Content-Type"] == (string)rows[id]["mimeType"], "Unexpected update type");
            contents[id] = body;
            rows[id]["size"] = body.Length.ToString(Invariant);
            rows[id]["version"] = (UInt64.Parse((string)rows[id]["version"], Invariant) + 1).ToString(Invariant);
            return Reply(rows[id]);
        }

        private static void Discovery()
        {
            Add(Root, "root", "Z Note notebook");
            foreach (var section in new[] { "pages", "images", "deleted" }) Add("dir-" + section, Root, section);
            Add("ini", Root, "desktop.ini", "text/plain");
            Add(Page, "dir-pages", "abcd.json", "application/json", new byte[4194304 + 123]);
            rows[Page]["version"] = Version;
            for (int i = 0; i < contents[Page].Length; i++) contents[Page][i] = (byte)(i % 253);
            incomplete = true;
            Reject("find", null, Invalid);
            incomplete = false;
            repeatToken = true;
            Reject("find", null, Invalid);
            repeatToken = false;
            Add("second", "root", "Z Note notebook");
            Reject("find", null, Invalid);
            rows.Remove("second");
            Add("alias", Root, "Pages");
            Reject("find", null, Invalid);
            rows.Remove("alias");
            var found = Call("find", null);
            Reject("select", new Json { { "treeId", "wrong-tree" } }, Input);
            Call("select", found);
            rows["dir-pages"]["id"] = "replacement";
            Reject("scan", found, Conflict);
            rows["dir-pages"]["id"] = "dir-pages";
            Add("link", "dir-pages", "link.json", "application/vnd.google-apps.shortcut", new byte[] { 1 });
            Reject("scan", found, Invalid);
            rows.Remove("link");
            var scan = Scan();
            Json entry = ((List<Json>)scan["pages"]).Single();
            Check((string)entry["version"] == Version && entry.Count == 5, "Large versions must remain strings");
        }

        private static void Reads()
        {
            var args = Args("pages", "abcd.json");
            int total = contents[Page].Length;
            for (int offset = 0; offset < total; offset += 32768)
            {
                int count = Math.Min(32768, total - offset);
                args["offset"] = offset;
                args["length"] = count;
                byte[] bytes = Convert.FromBase64String((string)Call("read", args)["base64"]);
                Check(bytes.Length == count, "Short response");
                for (int i = 0; i < count; ++i)
                    if (bytes[i] != contents[Page][offset + i]) throw new Exception("Wrong range slice");
            }
            Check(stats == 4 && reads == 2, "129 frames must use two ranges with pre/post stat");
            Call("validate", args);
            args["offset"] = 0;
            args["length"] = 32768;
            badRange = true;
            Reject("read", args, Invalid);
            badRange = false;
            race = true;
            Reject("read", args, Conflict);
            race = false;
            Reject("validate", args, Conflict);
            Add("copy", "dir-pages", "ABCD.JSON", "application/json", new byte[] { 1 });
            Reject("scan", args, Invalid);
            rows.Remove("copy");
            Reject("read", args, Conflict);
            Scan();
        }

        private static Json Begin(Json target, int size)
        {
            target["size"] = size;
            return Call("writeBegin", target);
        }

        private static Json Chunk(Json write, int offset, params byte[] bytes)
        { return new Json(write) { { "offset", offset }, { "base64", Convert.ToBase64String(bytes) } }; }

        private static void Writes()
        {
            var image = Args("images", "pic1.jpg");
            Reject("writeBegin", new Json(image) { { "size", 104857601 } }, Input);
            Reject("writeBegin", new Json(image) { { "size", 0 } }, Input);
            Reject("writeBegin", Args("pages", "../abcd.json"), Input);
            var write = Begin(image, 3);
            Reject("writeChunk", Chunk(write, 1, 8), Input);
            Reject("writeChunk", Chunk(write, 0, 8, 9, 10, 11), Input);
            Call("writeChunk", Chunk(write, 0, 1));
            Reject("writeCommit", write, Input);
            Call("writeAbort", write);
            Reject("writeCommit", write, Input);
            Check(mutations == 0, "A partial or aborted write reached Drive");

            write = Begin(image, 5);
            Call("writeChunk", Chunk(write, 0, 255, 216));
            Call("writeChunk", Chunk(write, 2, 0, 255, 217));
            string id = (string)Call("writeCommit", write)["id"];
            Check((string)rows[id]["mimeType"] == "image/jpeg" && contents[id].SequenceEqual(new byte[] { 255, 216, 0, 255, 217 }), "Multipart image bytes");
            Reject("writeCommit", write, Input);
            Call("validate", image);

            write = Begin(image, 2);
            Call("writeChunk", Chunk(write, 0, 42, 255));
            var saved = Call("writeCommit", write);
            Check((string)saved["id"] == id && (string)saved["version"] == "2" && contents[id].SequenceEqual(new byte[] { 42, 255 }), "Media PATCH");
            Call("validate", image);
            write = Begin(image, 1);
            Call("writeChunk", Chunk(write, 0, 1));
            rows[id]["version"] = "3";
            Reject("writeCommit", write, Conflict);
            Reject("trash", image, Conflict);
            Check(mutations == 2 && contents[id][0] == 42, "Concurrent update was overwritten");

            Scan();
            image = Args("images", "pic1.jpg");
            Check((bool)Call("trash", image)["removed"] && (bool)rows[id]["trashed"], "Trash was not confirmed");
            Check(!(bool)Call("trash", image)["removed"] && mutations == 3, "Repeated trash should be a no-op");
            var marker = Args("deleted", "i_pic1_123.del");
            Reject("writeBegin", new Json(marker) { { "size", 1 } }, Input);
            string markerId = (string)Call("writeCommit", Begin(marker, 0))["id"];
            Check(contents[markerId].Length == 0 && (string)rows[markerId]["mimeType"] == "application/octet-stream", "Empty tombstone");
            Call("validate", marker);

            write = Begin(image, 1);
            Call("writeChunk", Chunk(write, 0, 1));
            duplicateOnCreate = true;
            Reject("writeCommit", write, Conflict);
            Reject("writeCommit", write, Input);
            Check(mutations == 5, "Ambiguous creation must never replay");
        }

        public static void Main()
        {
            using (var account = new DriveAccount("synthetic"))
            using (folder = new DriveFolder(account, Send))
            {
                Discovery();
                Reads();
                Writes();
            }
            Console.WriteLine("Offline Windows Google Drive folder tests passed (" + checks + " checks).");
        }
    }
}

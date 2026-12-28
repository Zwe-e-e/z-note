using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;
using Json = System.Collections.Generic.Dictionary<string, object>;
using Strings = System.Collections.Generic.Dictionary<string, string>;

namespace ZNote.NativeHost
{
    internal static class NativeDriveNotebookTests
    {
        private const string Data = "DataError", Input = "TypeMismatchError", Changed = "InvalidModificationError";
        private const string Files = "/drive/v3/files", Id = "file_1", Name = "Trip \u2013 Tokyo.znote.json";
        private const string Strong = "\"current\"", Weak = "W/\"weak\"";
        private static readonly CultureInfo Invariant = CultureInfo.InvariantCulture;
        private static readonly byte[] Empty = Encoding.UTF8.GetBytes("{\"format\":\"znote-drive-1\",\"files\":[]}");
        private static DriveNotebook client;
        private static int checks, requests, ranges, writes;
        private static string tag = Strong;
        private static string fault;
        private static Json row;
        private static byte[] contents;

        private static void Check(bool ok, string message)
        {
            if (!ok) throw new Exception(message);
            ++checks;
        }
        private static Json Call(string method, Json args = null)
        { return (Json)client.Handle("google." + method, args ?? new Json()); }
        private static void Reject(string method, Json args, string expected)
        {
            try { Call(method, args); }
            catch (DriveError error)
            {
                Check(error.Name == expected, method + " returned " + error.Name + " instead of " + expected);
                return;
            }
            throw new Exception(method + " unexpectedly succeeded");
        }

        private static void Reset(byte[] bytes)
        {
            contents = bytes;
            row = new Json { { "name", Name }, { "id", Id }, { "version", "9007199254740993" },
                { "size", bytes.Length.ToString(Invariant) }, { "trashed", false }, { "mimeType", "application/json" },
                { "modifiedTime", "2026-09-30T15:12:54.456Z" },
                { "appProperties", new Json { { "znote", "notebook1" }, { "other", "private" } } } };
            fault = null;
        }
        private static DriveReply Reply(Json data)
        { return new DriveReply(200, Encoding.UTF8.GetBytes(UpdateFiles.Json(65536).Serialize(data)), tag, null); }

        private static DriveReply Send(DriveAccount account, string method, string path, Strings query, Strings headers, byte[] body, int limit)
        {
            ++requests;
            if (method == "GET" && path == Files)
            {
                Check(query["q"] == "trashed=false and appProperties has { key='znote' and value='notebook1' }"
                    && query["spaces"] == "drive" && query["pageSize"] == "100", "Listing must use the native app filter");
                var page = new Json { { "incompleteSearch", fault == "partial" }, { "files", new[] { row } } };
                if (!query.ContainsKey("pageToken") || fault == "loop") page["nextPageToken"] = "next-2";
                else Check(query["pageToken"] == "next-2", "Bad pagination");
                return Reply(page);
            }
            if (method == "GET" && path == Files + "/" + Id && query.ContainsKey("fields")) return Reply(row);
            if (method == "POST" && path == "/upload" + Files)
            {
                ++writes;
                Check(query["uploadType"] == "multipart" && !headers.ContainsKey("If-Match"), "Create should use multipart");
                string delimiter = "--" + headers["Content-Type"].Split('=')[1];
                string text = Encoding.UTF8.GetString(body);
                string head = delimiter + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n";
                string media = "\r\n" + delimiter + "\r\nContent-Type: application/json\r\n\r\n";
                int end = text.IndexOf(media, StringComparison.Ordinal);
                Check(text.StartsWith(head, StringComparison.Ordinal) && end > head.Length, "Missing creation metadata");
                Json meta = UpdateFiles.Json(2048).Deserialize<Json>(text.Substring(head.Length, end - head.Length));
                Check((string)meta["name"] == Name && (string)meta["mimeType"] == "application/json" && meta.Count == 3
                    && (string)((Json)meta["appProperties"])["znote"] == "notebook1", "New file must have the mobile app tag");
                Check(text.Substring(end + media.Length) == Encoding.UTF8.GetString(Empty) + "\r\n" + delimiter + "--\r\n",
                    "Wrong uploaded bytes or multipart boundary");
                if (fault == "timeout") throw new DriveError("NetworkError", "Unknown outcome");
                Reset(Empty);
                return Reply(row);
            }
            Check(tag == Strong ? headers["If-Match"] == Strong : !headers.ContainsKey("If-Match"),
                "Only a strong HTTP tag may be sent");
            if (method == "GET" && path == Files + "/" + Id && query["alt"] == "media")
            {
                ++ranges;
                string range = headers["Range"].Substring("bytes=".Length);
                string[] parts = range.Split('-');
                int offset = Int32.Parse(parts[0], Invariant), last = Int32.Parse(parts[1], Invariant);
                Check(last - offset + 1 == limit && limit <= 4194304 && headers["Accept-Encoding"] == "identity", "Invalid range");
                byte[] bytes = new byte[fault == "short" ? limit - 1 : limit];
                Buffer.BlockCopy(contents, offset, bytes, 0, bytes.Length);
                if (fault == "mid-read") row["version"] = "9007199254740994";
                return new DriveReply(fault == "whole" ? 200 : 206, bytes, tag,
                    "bytes " + range + "/" + (fault == "range" ? "1" : row["size"]));
            }
            Check(method == "PATCH" && path == "/upload" + Files + "/" + Id && query["uploadType"] == "media"
                && headers["Content-Type"] == "application/json", "Unexpected mutation");
            ++writes;
            if (fault == "timeout") throw new DriveError("NetworkError", "Unknown outcome");
            contents = body;
            row["size"] = body.Length.ToString(Invariant);
            if (fault != "unchanged") row["version"] = (UInt64.Parse((string)row["version"], Invariant) + 1).ToString(Invariant);
            if (fault == "wrong-id") row["id"] = "other";
            if (fault == "wrong-tag") row.Remove("appProperties");
            return Reply(row);
        }

        private static Json Target()
        {
            Json stat = Call("stat", new Json { { "id", Id } });
            return new Json { { "id", Id }, { "etag", stat["etag"] } };
        }
        private static Json Range(Json target, int offset, int length)
        { return new Json(target) { { "offset", offset }, { "length", length } }; }
        private static Json Begin(int size, Json target = null)
        { return Call("writeBegin", new Json(target ?? new Json()) { { "name", Name }, { "size", size } }); }
        private static Json Chunk(Json write, int offset, string text)
        { return new Json(write) { { "offset", offset }, { "base64", text } }; }
        private static Json Stage(byte[] bytes, Json target = null)
        {
            var write = Begin(bytes.Length, target);
            for (int offset = 0; offset < bytes.Length; offset += 32768)
            {
                int length = Math.Min(32768, bytes.Length - offset);
                var result = Call("writeChunk", Chunk(write, offset, Convert.ToBase64String(bytes, offset, length)));
                Check((int)result["written"] == offset + length, "Wrong write offset");
            }
            return write;
        }

        private static void ScopeAndIdentity()
        {
            Reset(Empty);
            var first = Call("list", new Json { { "q", "ignore me" } });
            var file = ((List<Json>)first["files"]).Single();
            Check((string)file["version"] == "9007199254740993" && !file.ContainsKey("etag")
                && ((Json)file["appProperties"]).Count == 1, "Listing must expose only notebook metadata");
            Json next = new Json { { "pageToken", first["nextPageToken"] } };
            Check(!Call("list", next).ContainsKey("nextPageToken"), "Pagination must end");
            fault = "loop"; Reject("list", next, Data);
            fault = "partial"; Reject("list", null, Data);
            int before = requests;
            Reject("list", new Json { { "pageToken", new string('x', 16385) } }, Input);
            Reject("stat", new Json { { "id", "../bad" } }, Input);
            Reject("folder.find", null, "NotSupportedError");
            Reject("trash", null, "NotSupportedError");
            Reject("read", Range(new Json { { "id", Id }, { "etag", Strong } }, 0, 1), Changed);
            Check(requests == before, "Unobserved or out-of-scope access reached Drive");
            Json lookup = new Json { { "id", Id } };
            foreach (var key in new[] { "appProperties", "trashed", "version", "size", "modifiedTime", "id", "name" })
            {
                Reset(Empty); row.Remove(key);
                Reject("list", null, Data);
                Reject("stat", lookup, Data);
            }
            Reset(Empty); row["trashed"] = true; Reject("stat", lookup, Data);
            Reset(Empty); row["appProperties"] = new Json { { "znote", "other" } }; Reject("stat", lookup, Data);
            Reset(Empty); row["mimeType"] = "application/vnd.google-apps.shortcut"; Reject("stat", lookup, Data);
            Reset(Empty); row["id"] = "other"; Reject("stat", lookup, Data);
            Reset(Empty); row["size"] = "104857601"; Reject("stat", lookup, Data);
            Reset(Empty); row["size"] = "0"; Reject("stat", lookup, Data);
            Reset(Empty); row["version"] = "001"; Reject("stat", lookup, Data);
            Reset(Empty); var old = Target(); row.Remove("appProperties");
            Reject("stat", lookup, Data);
            Reject("read", Range(old, 0, 1), Changed);
        }

        // The mobile format has 192 KiB inner base64 chunks. Windows sends
        // the same file over a 32 KiB bridge and uses larger HTTP windows.
        private static byte[] MobileFile()
        {
            byte[] data = Encoding.UTF8.GetBytes("{\"id\":\"note1\",\"title\":\"" + new string('z', 3200000) + "\"}");
            var chunks = new List<string>();
            for (int i = 0; i < data.Length; i += 196608)
                chunks.Add(Convert.ToBase64String(data, i, Math.Min(196608, data.Length - i)));
            return Encoding.UTF8.GetBytes("{\"format\":\"znote-drive-1\",\"files\":[[\"pages\",\"note1.json\",100,[\""
                + String.Join("\",\"", chunks) + "\"]]]}");
        }

        private static void Transfers()
        {
            Reset(Empty);
            Reject("writeBegin", new Json { { "name", "../bad" }, { "size", 20 } }, Input);
            Reject("writeBegin", new Json { { "name", Name }, { "size", 104857601 } }, Input);
            Reject("writeBegin", new Json { { "name", Name }, { "size", 0 } }, Input);
            var partial = Begin(5);
            Reject("writeChunk", Chunk(partial, 1, "YQ=="), Input);
            Reject("writeChunk", Chunk(partial, 0, "not-base64"), Input);
            Reject("writeChunk", Chunk(partial, 0, "YWJjZGVm"), Input);
            Reject("writeCommit", partial, Input);
            var cancelled = Stage(Empty);
            Call("writeAbort", cancelled);
            Reject("writeCommit", cancelled, Input);
            Check(writes == 0, "Aborted or partial writes must stay local");

            Json create = Stage(Empty);
            var created = Call("writeCommit", create);
            Check((string)created["id"] == Id && (string)created["etag"] == Strong, "Create result identity");
            Reject("writeCommit", create, Input);
            var target = Target();
            Reject("read", Range(target, -1, 1), Input);
            Reject("read", Range(target, 0, Empty.Length + 1), Input);
            Reject("read", Range(new Json { { "id", Id }, { "etag", "wrong" } }, 0, 1), Changed);
            fault = "whole";
            Check((string)Call("read", Range(target, 0, Empty.Length))["base64"] == Convert.ToBase64String(Empty), "Whole response");
            foreach (string failure in new[] { "short", "range", "mid-read" })
            {
                Reset(Empty); fault = failure;
                Reject("read", Range(Target(), 0, 1), failure == "mid-read" ? Changed : Data);
            }
            Reset(Empty);
            byte[] mobile = MobileFile();
            var saved = Call("writeCommit", Stage(mobile, Target()));
            Check((string)saved["version"] == "9007199254740994" && contents.SequenceEqual(mobile), "Exact PATCH payload");
            tag = Weak;
            target = Target();
            Check((string)target["etag"] == "version-9007199254740994", "Weak tag must fall back to revision");
            int before = ranges;
            for (int i = 0; i < mobile.Length; i += 32768)
            {
                int length = Math.Min(32768, mobile.Length - i);
                var part = Call("read", Range(target, i, length));
                Check((string)part["base64"] == Convert.ToBase64String(mobile, i, length), "Read bytes changed");
            }
            Check(ranges == before + 2, "Expected two bounded HTTP windows");
            Call("writeCommit", Stage(Empty, Target()));
            tag = Strong;
        }

        private static void Conflicts()
        {
            Reset(Empty);
            int before = writes;
            var update = Stage(Empty, Target());
            row["version"] = "9007199254740994";
            Reject("writeCommit", update, Changed);
            Reject("writeCommit", update, Input);
            update = Stage(Empty, Target());
            row.Remove("appProperties");
            Reject("writeCommit", update, Data);
            Check(writes == before, "Concurrent or untagged file must never be overwritten");
            foreach (string failure in new[] { "wrong-id", "unchanged", "wrong-tag", "timeout", "timeout-create" })
            {
                Reset(Empty);
                var write = Stage(Empty, failure == "timeout-create" ? null : Target());
                fault = failure == "timeout-create" ? "timeout" : failure;
                before = writes;
                Reject("writeCommit", write, fault == "timeout" ? "NetworkError" : fault == "wrong-tag" ? Data : Changed);
                Reject("writeCommit", write, Input);
                Check(writes == before + 1, "Ambiguous response was replayed");
            }
        }

        public static void Main()
        {
            using (var account = new DriveAccount("synthetic", true))
            using (client = new DriveNotebook(account, Send))
            {
                ScopeAndIdentity();
                Transfers();
                Conflicts();
            }
            Reject("list", null, "AbortError");
            Console.WriteLine("Offline Windows Google Drive single-file tests passed (" + checks + " checks).");
        }
    }
}

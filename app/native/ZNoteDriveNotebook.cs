// Limited Drive grant. The shared JS codec owns znote-drive-1. This client
// transfers its bytes only for app-tagged notebooks observed on this connection.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using Json = System.Collections.Generic.Dictionary<string, object>;
using Strings = System.Collections.Generic.Dictionary<string, string>;

namespace ZNote.NativeHost
{
    internal sealed class DriveNotebook : IDisposable
    {
        private const string Files = "/drive/v3/files";
        private const string Fields = "id,name,size,modifiedTime,version,trashed,appProperties,mimeType,shortcutDetails";
        private const string Filter = "trashed=false and appProperties has { key='znote' and value='notebook1' }";
        private const int MaxFile = 100 * 1024 * 1024, MaxChunk = 196608, MaxReply = 1024 * 1024;
        private static readonly CultureInfo Invariant = CultureInfo.InvariantCulture;

        internal delegate DriveReply Transport(DriveAccount account, string method, string path,
            Strings query, Strings headers, byte[] body, int limit);
        private readonly DriveAccount account;
        private readonly Transport request;
        private Snapshot observed;
        private Upload pending;
        private byte[] window;
        private int start;
        private bool closed;

        internal DriveNotebook(DriveAccount account) : this(account, DriveHttp.Request) { }
        internal DriveNotebook(DriveAccount account, Transport request)
        {
            this.account = account;
            this.request = request;
        }

        public void Dispose()
        {
            closed = true;
            pending = null;
            Forget();
        }

        private void Forget() { observed = null; window = null; }
        private static DriveError Invalid()
        { return new DriveError("DataError", "Google Drive returned incomplete or invalid notebook details."); }
        private static DriveError Input()
        { return new DriveError("TypeMismatchError", "Invalid Google Drive notebook transfer details."); }
        private static DriveError Changed()
        { return new DriveError("InvalidModificationError", "This Google Drive notebook changed. Sync again before saving."); }

        private static object Value(Json obj, string key)
        {
            object value;
            return obj != null && obj.TryGetValue(key, out value) ? value : null;
        }
        private static int Number(Json args, string key)
        {
            object value = Value(args, key);
            if (!(value is int || value is long)) throw Input();
            long number = Convert.ToInt64(value, Invariant);
            if (number < 0 || number > MaxFile) throw Input();
            return (int)number;
        }
        private static bool ValidId(string id)
        { return id != null && Regex.IsMatch(id, @"\A[A-Za-z0-9_-]{1,256}\z"); }
        private static bool ValidName(string name)
        {
            return !String.IsNullOrWhiteSpace(name) && name.Length <= 255 && name != "." && name != ".."
                && !Regex.IsMatch(name, @"[\\/\p{Cc}]");
        }
        private static bool ValidToken(string token)
        { return !String.IsNullOrEmpty(token) && token.Length <= 16384 && Regex.IsMatch(token, @"\A[!-~]+\z"); }

        private sealed class Snapshot
        {
            internal readonly string Id, Name, Modified, Tag;
            internal readonly int Size;
            internal readonly ulong Version;
            // A Drive version can exceed JS integer precision. It is a local
            // comparison token only and must never become an If-Match header.
            internal string Revision { get { return Tag ?? "version-" + Version.ToString(Invariant); } }

            internal Snapshot(Json data, string tag)
            {
                Id = Value(data, "id") as string;
                Name = Value(data, "name") as string;
                Modified = Value(data, "modifiedTime") as string;
                string version = Value(data, "version") as string, size = Value(data, "size") as string;
                string mime = Value(data, "mimeType") as string;
                DateTimeOffset timestamp;
                if (!ValidId(Id) || !ValidName(Name) || !Object.Equals(Value(data, "trashed"), false)
                    || Value(Value(data, "appProperties") as Json, "znote") as string != "notebook1"
                    || (mime != "application/json" && mime != "application/octet-stream") || data.ContainsKey("shortcutDetails")
                    || !Int32.TryParse(size, NumberStyles.None, Invariant, out Size) || size != Size.ToString(Invariant)
                    || !UInt64.TryParse(version, NumberStyles.None, Invariant, out Version) || Version == 0 || version != Version.ToString(Invariant)
                    || Modified == null || Modified.Length > 64
                    || !Regex.IsMatch(Modified, @"\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})\z")
                    || !DateTimeOffset.TryParse(Modified, Invariant, DateTimeStyles.None, out timestamp)) throw Invalid();
                if (tag != null && tag.Length <= 1024 && Regex.IsMatch(tag, "\\A\"[!#-~]+\"\\z")) Tag = tag;
            }

            internal Json Metadata(bool withRevision)
            {
                Json metadata = new Json { { "id", Id }, { "name", Name }, { "size", Size.ToString(Invariant) },
                    { "version", Version.ToString(Invariant) }, { "modifiedTime", Modified }, { "trashed", false },
                    { "appProperties", new Json { { "znote", "notebook1" } } } };
                if (withRevision) metadata["etag"] = Revision;
                return metadata;
            }

            internal void Require(Snapshot current)
            {
                if (Id != current.Id || Name != current.Name || Modified != current.Modified
                    || Size != current.Size || Version != current.Version || Tag != current.Tag) throw Changed();
            }
        }

        private Json List(Json args)
        {
            Strings query = new Strings { { "q", Filter }, { "spaces", "drive" }, { "pageSize", "100" },
                { "fields", "incompleteSearch,nextPageToken,files(" + Fields + ")" } };
            string token = Value(args, "pageToken") as string;
            if (args != null && args.ContainsKey("pageToken"))
            {
                if (!ValidToken(token)) throw Input();
                query["pageToken"] = token;
            }
            Json page = request(account, "GET", Files, query, new Strings(), null, MaxReply).Json();
            IList records = Value(page, "files") as IList;
            if (records == null || records.Count > 100
                || (page.ContainsKey("incompleteSearch") && !Object.Equals(page["incompleteSearch"], false))) throw Invalid();
            List<Json> files = new List<Json>();
            HashSet<string> ids = new HashSet<string>();
            foreach (object record in records)
            {
                var item = new Snapshot(record as Json, null);
                if (!ids.Add(item.Id)) throw Invalid();
                files.Add(item.Metadata(false));
            }
            Json result = new Json { { "files", files } };
            if (page.ContainsKey("nextPageToken"))
            {
                string next = page["nextPageToken"] as string;
                if (!ValidToken(next) || next == token) throw Invalid();
                result["nextPageToken"] = next;
            }
            return result;
        }

        private Snapshot Stat(string id)
        {
            if (!ValidId(id)) throw Input();
            DriveReply reply = request(account, "GET", Files + "/" + id, new Strings { { "fields", Fields } },
                new Strings(), null, MaxReply);
            var item = new Snapshot(reply.Json(), reply.ETag);
            if (item.Id != id) throw Invalid();
            if (item.Size == 0 || item.Size > MaxFile)
                throw new DriveError("DataError", "This Google Drive notebook is empty or exceeds the 100 MB limit.");
            return item;
        }

        private Snapshot Expected(Json args)
        {
            if (observed == null || observed.Id != Value(args, "id") as string || observed.Revision != Value(args, "etag") as string)
                throw Changed();
            return observed;
        }

        private static Strings Headers(Snapshot expected)
        {
            Strings headers = new Strings();
            if (expected != null && expected.Tag != null) headers["If-Match"] = expected.Tag;
            return headers;
        }

        private Json Read(Json args)
        {
            Snapshot item = Expected(args);
            int offset = Number(args, "offset"), length = Number(args, "length");
            if (length < 1 || length > MaxChunk || offset + length > item.Size) throw Input();
            // The bridge sends small messages. Fetch larger ranges, always
            // scoped to the exact tagged revision returned by google.stat.
            if (window == null || offset == 0 || offset < start || offset + length > start + window.Length)
            {
                int count = Math.Min(item.Size - offset, 4 * 1024 * 1024);
                string range = offset.ToString(Invariant) + "-" + (offset + count - 1).ToString(Invariant);
                Strings headers = Headers(item);
                headers["Accept-Encoding"] = "identity";
                headers["Range"] = "bytes=" + range;
                Forget();
                item.Require(Stat(item.Id));
                DriveReply reply = request(account, "GET", Files + "/" + item.Id, new Strings { { "alt", "media" } },
                    headers, null, count);
                bool partial = reply.Status == 206 && reply.ContentRange == "bytes " + range + "/" + item.Size.ToString(Invariant);
                bool whole = reply.Status == 200 && offset == 0 && count == item.Size;
                if ((!partial && !whole) || reply.Body == null || reply.Body.Length != count) throw Invalid();
                item.Require(Stat(item.Id));
                observed = item;
                window = reply.Body;
                start = offset;
            }
            string encoded = Convert.ToBase64String(window, offset - start, length);
            if (offset + length == item.Size) window = null;
            return new Json { { "base64", encoded } };
        }

        private sealed class Upload
        {
            internal readonly string Id = Guid.NewGuid().ToString("N");
            internal readonly DateTime Started = DateTime.UtcNow;
            internal readonly Snapshot Prior;
            internal readonly string Name, Type;
            internal readonly byte[] Body;
            internal readonly int Size, Start;
            internal int Written;

            internal Upload(Snapshot prior, string name, int size)
            {
                Prior = prior;
                Name = name;
                Size = size;
                if (prior != null)
                {
                    Type = "application/json";
                    Body = new byte[size];
                    return;
                }
                string boundary = "ZNote-" + Guid.NewGuid().ToString("N");
                Type = "multipart/related; boundary=" + boundary;
                string metadata = new JavaScriptSerializer().Serialize(new Json { { "name", name }, { "mimeType", "application/json" },
                    { "appProperties", new Json { { "znote", "notebook1" } } } });
                byte[] head = Encoding.UTF8.GetBytes("--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n"
                    + metadata + "\r\n--" + boundary + "\r\nContent-Type: application/json\r\n\r\n");
                byte[] tail = Encoding.UTF8.GetBytes("\r\n--" + boundary + "--\r\n");
                Start = head.Length;
                Body = new byte[Start + size + tail.Length];
                head.CopyTo(Body, 0);
                tail.CopyTo(Body, Start + size);
            }

            internal Json Append(Json args)
            {
                string text = Value(args, "base64") as string;
                if (Number(args, "offset") != Written || String.IsNullOrEmpty(text) || text.Length > MaxChunk / 3 * 4) throw Input();
                byte[] chunk;
                try { chunk = Convert.FromBase64String(text); }
                catch (FormatException) { throw Input(); }
                if (chunk.Length == 0 || Written + chunk.Length > Size || Convert.ToBase64String(chunk) != text) throw Input();
                chunk.CopyTo(Body, Start + Written);
                Written += chunk.Length;
                return new Json { { "written", Written } };
            }
        }

        private Json Begin(Json args)
        {
            int size = Number(args, "size");
            string name = Value(args, "name") as string;
            if (size == 0 || !ValidName(name)) throw Input();
            Snapshot prior = (args.ContainsKey("id") || args.ContainsKey("etag")) ? Expected(args) : null;
            if (prior != null && prior.Name != name) throw Changed();
            window = null;
            pending = new Upload(prior, name, size);
            return new Json { { "writeId", pending.Id } };
        }

        private Json Commit(Upload upload)
        {
            // Consume this ID before issuing any request. An ambiguous outcome
            // requires a fresh list/stat, never replaying a create or update.
            pending = null;
            if (upload.Written != upload.Size) throw Input();
            Forget();
            Snapshot prior = upload.Prior;
            if (prior != null) prior.Require(Stat(prior.Id));
            Strings headers = Headers(prior);
            headers["Content-Type"] = upload.Type;
            Strings query = new Strings { { "uploadType", prior == null ? "multipart" : "media" }, { "fields", Fields } };
            string path = "/upload" + Files + (prior == null ? "" : "/" + prior.Id);
            DriveReply reply = request(account, prior == null ? "POST" : "PATCH", path, query, headers, upload.Body, MaxReply);
            if (reply.Status != 200 && reply.Status != 201) throw Invalid();
            var saved = new Snapshot(reply.Json(), reply.ETag);
            if (saved.Name != upload.Name || saved.Size != upload.Size
                || (prior != null && (saved.Id != prior.Id || saved.Version <= prior.Version))) throw Changed();
            return saved.Metadata(true);
        }

        internal object Handle(string method, Json args)
        {
            if (closed) throw new DriveError("AbortError", "The Google Drive connection has closed.");
            if (pending != null && DateTime.UtcNow - pending.Started > TimeSpan.FromMinutes(15)) pending = null;
            string writeId = Value(args, "writeId") as string;
            if (method == "google.writeAbort")
            {
                if (pending != null && writeId == pending.Id) pending = null;
                return new Json { { "aborted", true } };
            }
            if (method == "google.writeCommit" || method == "google.writeChunk")
            {
                if (pending == null || writeId != pending.Id) throw Input();
                return method == "google.writeChunk" ? pending.Append(args) : Commit(pending);
            }
            if (pending != null) throw new DriveError("InvalidStateError", "Finish the current Google Drive transfer first.");
            switch (method)
            {
                case "google.list": return List(args);
                case "google.stat":
                    Forget();
                    observed = Stat(Value(args, "id") as string);
                    return observed.Metadata(true);
                case "google.read": return Read(args);
                case "google.writeBegin": return Begin(args);
                default: throw new DriveError("NotSupportedError", "Unsupported notebook operation.");
            }
        }
    }
}

// Google Drive's broad folder grant stays behind this narrow protocol. The
// editor can select only a discovered notebook and address files by scan/name.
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
    internal sealed class DriveFolder : IDisposable
    {
        private const string Files = "/drive/v3/files";
        private const string Notebook = "Z Note notebook";
        private const string FolderType = "application/vnd.google-apps.folder";
        private const string Fields = "id,name,parents,trashed,version,size,mimeType,modifiedTime,shortcutDetails";
        private const int MaxFile = 100 * 1024 * 1024, MaxChunk = 196608, MaxReply = 1024 * 1024;
        private static readonly string[] Sections = { "pages", "images", "deleted" };
        private static readonly CultureInfo Invariant = CultureInfo.InvariantCulture;

        internal delegate DriveReply Transport(DriveAccount account, string method, string path,
            Strings query, Strings headers, byte[] body, int limit);
        private readonly DriveAccount account;
        private readonly Transport request;
        private Location offer;
        private Scan scan;
        private Upload pending;
        private Entry cachedEntry;
        private byte[] cachedBytes;
        private int cachedOffset;
        private bool disposed;

        internal DriveFolder(DriveAccount account) : this(account, DriveHttp.Request) { }
        internal DriveFolder(DriveAccount account, Transport request)
        {
            this.account = account;
            this.request = request;
        }

        public void Dispose()
        {
            disposed = true;
            pending = null;
            offer = null;
            scan = null;
            ClearRead();
        }

        private static DriveError Invalid()
        { return new DriveError("DataError", "Google Drive returned invalid or incomplete notebook details."); }
        private static DriveError Input()
        { return new DriveError("TypeMismatchError", "Invalid Google Drive transfer details."); }
        private static DriveError Conflict()
        { return new DriveError("InvalidModificationError", "This Google Drive notebook changed. Sync again before saving."); }
        private static DriveError Ambiguous()
        { return new DriveError("DataError", "The Google Drive notebook has duplicate or conflicting files. Check the copies before syncing."); }

        private static object Value(Json row, string key)
        {
            object value;
            return row != null && row.TryGetValue(key, out value) ? value : null;
        }

        private static int Number(Json args, string key)
        {
            object value = Value(args, key);
            if (!(value is int || value is long)) throw Input();
            long n = Convert.ToInt64(value, Invariant);
            if (n < 0 || n > MaxFile) throw Input();
            return (int)n;
        }

        private static bool ValidId(string id)
        { return id != null && Regex.IsMatch(id, @"\A[A-Za-z0-9_-]{1,256}\z"); }

        private static string LiveId(Json row, string parent)
        {
            string id = Value(row, "id") as string;
            if (!ValidId(id) || !Object.Equals(Value(row, "trashed"), false) || row.ContainsKey("shortcutDetails")) throw Invalid();
            // The 'root' query alias is not the actual Drive ID of My Drive.
            if (parent != null)
            {
                IList parents = Value(row, "parents") as IList;
                if (id == parent || parents == null || parents.Count != 1 || parents[0] as string != parent) throw Invalid();
            }
            return id;
        }

        private static bool ValidName(string section, string name)
        {
            if (String.IsNullOrEmpty(name) || name.Length > 255 || Regex.IsMatch(name, @"[^\x00-\x7F]")) return false;
            string lower = name.ToLowerInvariant();
            if (section == "pages") return Regex.IsMatch(lower, @"\A[a-z0-9]{4,40}\.json\z");
            if (section == "images") return Regex.IsMatch(lower, @"\A[a-z0-9]{4,40}\.(json|png|jpg|gif|webp|pdf)\z");
            if (section != "deleted") return false;
            Match marker = Regex.Match(lower, @"\A[pi]_[a-z0-9]{4,40}_([0-9]+)\.del\z");
            ulong time;
            return marker.Success && UInt64.TryParse(marker.Groups[1].Value, NumberStyles.None, Invariant, out time)
                && time <= 9007199254740991UL;
        }

        private static string Mime(string name)
        {
            switch (name.Substring(name.LastIndexOf('.') + 1).ToLowerInvariant())
            {
                case "json": return "application/json";
                case "jpg": return "image/jpeg";
                case "png": return "image/png";
                case "gif": return "image/gif";
                case "webp": return "image/webp";
                case "pdf": return "application/pdf";
                default: return "application/octet-stream";
            }
        }

        private sealed class Location
        {
            internal readonly string Id;
            internal readonly Strings Directories = new Strings();
            internal Location(string id) { Id = id; }

            internal void Require(string id, Strings dirs)
            {
                if (Id != id || dirs == null || dirs.Count != Sections.Length) throw Conflict();
                foreach (string section in Sections)
                {
                    string actual;
                    if (!dirs.TryGetValue(section, out actual) || actual != Directories[section]) throw Conflict();
                }
            }
        }

        private sealed class Entry
        {
            internal readonly string Id, Name, Parent, Modified, Tag;
            internal readonly ulong Version;
            internal readonly int Size;

            internal Entry(Json row, string parent, string section, string tag = null)
            {
                Parent = parent;
                Id = LiveId(row, parent);
                Name = Value(row, "name") as string;
                string type = Value(row, "mimeType") as string;
                string size = Value(row, "size") as string;
                string version = Value(row, "version") as string;
                Modified = Value(row, "modifiedTime") as string;
                DateTimeOffset date;
                // Desktop clients may assign a generic binary type. Never open
                // Google-native documents, shortcuts or folders as media.
                if (!ValidName(section, Name) || type == null || !Regex.IsMatch(type, @"\A[!-~]+/[!-~]+\z")
                    || type.StartsWith("application/vnd.google-apps.", StringComparison.OrdinalIgnoreCase)
                    || !Int32.TryParse(size, NumberStyles.None, Invariant, out Size) || size != Size.ToString(Invariant)
                    || Size > MaxFile || (Size == 0 && section != "deleted")
                    || !UInt64.TryParse(version, NumberStyles.None, Invariant, out Version) || Version == 0 || version != Version.ToString(Invariant)
                    || Modified == null || Modified.Length > 64
                    || !Regex.IsMatch(Modified, @"\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})\z")
                    || !DateTimeOffset.TryParse(Modified, Invariant, DateTimeStyles.None, out date)) throw Invalid();
                // Only a strong HTTP ETag may go into If-Match. A Drive version
                // remains a decimal string at the JS boundary, even above 2^53.
                if (tag != null && tag.Length <= 1024 && Regex.IsMatch(tag, "\\A\"[!#-~]+\"\\z")) Tag = tag;
            }

            internal Json Metadata()
            {
                return new Json { { "id", Id }, { "name", Name }, { "version", Version.ToString(Invariant) },
                    { "size", Size }, { "modifiedTime", Modified } };
            }

            internal void Require(Entry current)
            {
                if (current == null || Id != current.Id || Name != current.Name || Parent != current.Parent
                    || Version != current.Version || Size != current.Size || Modified != current.Modified) throw Conflict();
            }
        }

        private sealed class Scan
        {
            internal readonly string Id = Guid.NewGuid().ToString("N");
            internal readonly Location Root;
            internal readonly Dictionary<string, Dictionary<string, Entry>> Items = new Dictionary<string, Dictionary<string, Entry>>();
            internal readonly HashSet<string> Ids;
            internal Scan(Location root)
            {
                Root = root;
                Ids = new HashSet<string>(root.Directories.Values) { root.Id };
            }

            internal Json Metadata()
            {
                Json result = new Json { { "scanId", Id } };
                foreach (string section in Sections)
                {
                    List<Json> entries = new List<Json>();
                    foreach (Entry entry in Items[section].Values) entries.Add(entry.Metadata());
                    result[section] = entries;
                }
                return result;
            }
        }

        // Both the parent and any optional name originate from validated
        // metadata or the fixed notebook name. Never accept an editor query.
        private IEnumerable<Json> Children(string parent, string name = null)
        {
            string filter = "trashed=false and '" + parent + "' in parents";
            if (name != null) filter += " and name='" + name + "'";
            Strings query = new Strings { { "q", filter }, { "spaces", "drive" }, { "pageSize", "100" },
                { "fields", "incompleteSearch,nextPageToken,files(" + Fields + ")" } };
            HashSet<string> seen = new HashSet<string>();
            int count = 0;
            for (;;)
            {
                Json page = request(account, "GET", Files, query, new Strings(), null, MaxReply).Json();
                IList rows = Value(page, "files") as IList;
                if (rows == null || (page.ContainsKey("incompleteSearch") && !Object.Equals(page["incompleteSearch"], false))
                    || rows.Count > 50000 - count) throw Invalid();
                count += rows.Count;
                foreach (object value in rows)
                {
                    Json row = value as Json;
                    string child = Value(row, "name") as string;
                    if (String.IsNullOrEmpty(child) || (name != null && child != name)) throw Invalid();
                    yield return row;
                }
                if (!page.ContainsKey("nextPageToken")) yield break;
                string token = page["nextPageToken"] as string;
                if (String.IsNullOrEmpty(token) || Encoding.UTF8.GetByteCount(token) > 16384
                    || seen.Count >= 1000 || !seen.Add(token)) throw Invalid();
                query["pageToken"] = token;
            }
        }

        private Location Discover()
        {
            Location root = null;
            foreach (Json row in Children("root", Notebook))
            {
                if (root != null) throw Ambiguous();
                if (Value(row, "mimeType") as string != FolderType) throw Invalid();
                root = new Location(LiveId(row, null));
            }
            if (root == null) throw new DriveError("DataError", "No Z Note notebook folder was found directly in My Drive. Check your Google account.");
            foreach (Json row in Children(root.Id))
            {
                string name = (string)row["name"];
                if (Array.IndexOf(Sections, name.ToLowerInvariant()) < 0) continue;
                string id = LiveId(row, root.Id);
                if (Array.IndexOf(Sections, name) < 0 || Value(row, "mimeType") as string != FolderType
                    || root.Directories.ContainsKey(name) || root.Directories.ContainsValue(id)) throw Ambiguous();
                root.Directories.Add(name, id);
            }
            if (root.Directories.Count != Sections.Length)
                throw new DriveError("DataError", "The Google Drive notebook needs pages, images and deleted folders.");
            return root;
        }

        private void CheckLocation(Location root)
        {
            root.Require(account.FolderId, account.Directories);
            Location found = Discover();
            root.Require(found.Id, found.Directories);
        }

        private Scan ScanFolder()
        {
            Location root = Discover();
            root.Require(account.FolderId, account.Directories);
            Scan result = new Scan(root);
            foreach (string section in Sections)
            {
                string parent = root.Directories[section];
                Dictionary<string, Entry> files = new Dictionary<string, Entry>(StringComparer.OrdinalIgnoreCase);
                foreach (Json row in Children(parent))
                {
                    string name = (string)row["name"];
                    if (!ValidName(section, name))
                    {
                        // Ignore unrelated desktop files. A conflict copy of a
                        // page, image record or deletion must never be skipped.
                        if (name.EndsWith(section == "deleted" ? ".del" : ".json", StringComparison.OrdinalIgnoreCase))
                            throw Ambiguous();
                        continue;
                    }
                    Entry entry = new Entry(row, parent, section);
                    if (files.ContainsKey(name) || !result.Ids.Add(entry.Id)) throw Ambiguous();
                    files.Add(name, entry);
                }
                result.Items.Add(section, files);
            }
            return result;
        }

        private void Validate()
        {
            Scan current = ScanFolder();
            scan.Root.Require(current.Root.Id, current.Root.Directories);
            foreach (string section in Sections)
            {
                Dictionary<string, Entry> files = current.Items[section];
                if (files.Count != scan.Items[section].Count) throw Conflict();
                foreach (Entry expected in scan.Items[section].Values)
                {
                    Entry entry;
                    if (!files.TryGetValue(expected.Name, out entry)) throw Conflict();
                    expected.Require(entry);
                }
            }
        }

        private Entry Stat(Entry expected, string section)
        {
            DriveReply reply = request(account, "GET", Files + "/" + expected.Id,
                new Strings { { "fields", Fields } }, new Strings(), null, MaxReply);
            Entry current = new Entry(reply.Json(), expected.Parent, section, reply.ETag);
            expected.Require(current);
            if (expected.Tag != null && expected.Tag != current.Tag) throw Conflict();
            return current;
        }

        private static Strings Headers(Entry entry)
        {
            Strings headers = new Strings();
            if (entry != null && entry.Tag != null) headers["If-Match"] = entry.Tag;
            return headers;
        }

        private void ClearRead()
        {
            cachedEntry = null;
            cachedBytes = null;
        }

        private byte[] Download(Entry entry, string section, int offset, int length)
        {
            Entry current = Stat(entry, section);
            string range = offset.ToString(Invariant) + "-" + (offset + length - 1).ToString(Invariant);
            Strings headers = Headers(current);
            headers["Range"] = "bytes=" + range;
            headers["Accept-Encoding"] = "identity";
            DriveReply reply = request(account, "GET", Files + "/" + entry.Id,
                new Strings { { "alt", "media" } }, headers, null, length);
            bool partial = reply.Status == 206 && reply.ContentRange == "bytes " + range + "/" + entry.Size.ToString(Invariant);
            bool whole = reply.Status == 200 && offset == 0 && length == entry.Size;
            if ((!partial && !whole) || reply.Body == null || reply.Body.Length != length) throw Invalid();
            Stat(current, section);
            return reply.Body;
        }

        // The bridge uses 32 KiB frames. Download a bounded window at a time,
        // checking the exact scanned revision before and after every range.
        private Json Read(Entry entry, string section, Json args)
        {
            if (entry == null) throw Conflict();
            int offset = Number(args, "offset"), length = Number(args, "length");
            if (length < 1 || length > MaxChunk || offset + length > entry.Size) throw Input();
            if (entry != cachedEntry || offset == 0 || offset < cachedOffset || offset + length > cachedOffset + cachedBytes.Length)
            {
                ClearRead();
                int count = Math.Min(4 * 1024 * 1024, entry.Size - offset);
                cachedBytes = Download(entry, section, offset, count);
                cachedOffset = offset;
                cachedEntry = entry;
            }
            string text = Convert.ToBase64String(cachedBytes, offset - cachedOffset, length);
            if (offset + length == entry.Size) ClearRead();
            return new Json { { "base64", text } };
        }

        // Drive permits multiple files with the same name. Verify the pinned
        // parent and exact sibling before each mutation and confirm afterwards.
        private void CheckTarget(string section, string name, Entry expected)
        {
            CheckLocation(scan.Root);
            string parent = scan.Root.Directories[section];
            bool found = false;
            foreach (Json row in Children(parent, name))
            {
                if (found || expected == null) throw Conflict();
                expected.Require(new Entry(row, parent, section));
                found = true;
            }
            if (!found && expected != null) throw Conflict();
        }

        private Json Trash(string section, string name, Entry prior)
        {
            if (prior == null) return new Json { { "removed", false } };
            CheckTarget(section, name, prior);
            Strings headers = Headers(Stat(prior, section));
            headers["Content-Type"] = "application/json";
            Json result = request(account, "PATCH", Files + "/" + prior.Id, new Strings { { "fields", "id,trashed" } },
                headers, Encoding.UTF8.GetBytes("{\"trashed\":true}"), MaxReply).Json();
            if (Value(result, "id") as string != prior.Id || !Object.Equals(Value(result, "trashed"), true)) throw Conflict();
            CheckTarget(section, name, null);
            scan.Items[section].Remove(name);
            scan.Ids.Remove(prior.Id);
            return new Json { { "removed", true } };
        }

        // Stage directly into the final media/multipart body. One bounded
        // buffer per connection, with no plaintext staging files on disk.
        private sealed class Upload
        {
            internal readonly string Id = Guid.NewGuid().ToString("N");
            internal readonly DateTime Started = DateTime.UtcNow;
            internal readonly string Section, Name, Parent, Type;
            internal readonly Entry Prior;
            internal readonly byte[] Body;
            internal readonly int Size, Start;
            internal int Written;

            internal Upload(string section, string name, string parent, int size, Entry prior)
            {
                Section = section;
                Name = name;
                Parent = parent;
                Prior = prior;
                Size = size;
                string mime = Mime(name);
                if (prior != null)
                {
                    Type = mime;
                    Body = new byte[size];
                    return;
                }
                string boundary = "ZNote-" + Guid.NewGuid().ToString("N");
                Type = "multipart/related; boundary=" + boundary;
                string metadata = new JavaScriptSerializer().Serialize(new Json {
                    { "name", name }, { "parents", new[] { parent } }, { "mimeType", mime } });
                byte[] head = Encoding.UTF8.GetBytes("--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n"
                    + metadata + "\r\n--" + boundary + "\r\nContent-Type: " + mime + "\r\n\r\n");
                byte[] tail = Encoding.UTF8.GetBytes("\r\n--" + boundary + "--\r\n");
                Start = head.Length;
                Body = new byte[Start + size + tail.Length];
                head.CopyTo(Body, 0);
                tail.CopyTo(Body, Start + size);
            }

            internal Json Chunk(Json args)
            {
                string text = Value(args, "base64") as string;
                if (Number(args, "offset") != Written || String.IsNullOrEmpty(text) || text.Length > MaxChunk / 3 * 4) throw Input();
                byte[] bytes;
                try { bytes = Convert.FromBase64String(text); }
                catch (FormatException) { throw Input(); }
                if (bytes.Length == 0 || Written + bytes.Length > Size || Convert.ToBase64String(bytes) != text) throw Input();
                bytes.CopyTo(Body, Start + Written);
                Written += bytes.Length;
                return new Json { { "written", Written } };
            }
        }

        private Json Commit(Upload upload)
        {
            if (upload.Written != upload.Size) throw Input();
            // Retire the write ID before any network operation. A timeout
            // after a successful create must never trigger a blind replay.
            pending = null;
            CheckTarget(upload.Section, upload.Name, upload.Prior);
            bool create = upload.Prior == null;
            Strings headers = Headers(create ? null : Stat(upload.Prior, upload.Section));
            headers["Content-Type"] = upload.Type;
            Strings query = new Strings { { "uploadType", create ? "multipart" : "media" }, { "fields", Fields } };
            string path = "/upload" + Files + (create ? "" : "/" + upload.Prior.Id);
            DriveReply reply = request(account, create ? "POST" : "PATCH", path, query, headers, upload.Body, MaxReply);
            Entry saved = new Entry(reply.Json(), upload.Parent, upload.Section);
            if (saved.Name != upload.Name || saved.Size != upload.Size
                || (create ? scan.Ids.Contains(saved.Id) : saved.Id != upload.Prior.Id || saved.Version <= upload.Prior.Version)) throw Conflict();
            CheckTarget(upload.Section, upload.Name, saved);
            scan.Items[upload.Section][saved.Name] = saved;
            scan.Ids.Add(saved.Id);
            return saved.Metadata();
        }

        internal object Handle(string method, Json args)
        {
            if (disposed) throw new DriveError("AbortError", "The Google Drive connection has closed.");
            if (pending != null && DateTime.UtcNow - pending.Started > TimeSpan.FromMinutes(15)) pending = null;
            string writeId = Value(args, "writeId") as string;
            if (method == "google.folder.writeAbort")
            {
                if (pending != null && pending.Id == writeId) pending = null;
                return new Json { { "aborted", true } };
            }
            if (method == "google.folder.writeChunk" || method == "google.folder.writeCommit")
            {
                if (pending == null || pending.Id != writeId) throw Input();
                if (method == "google.folder.writeChunk") return pending.Chunk(args);
                return Commit(pending);
            }
            if (pending != null) throw Conflict();
            if (method == "google.folder.find")
            {
                offer = null;
                offer = Discover();
                return new Json { { "treeId", offer.Id } };
            }
            string treeId = Value(args, "treeId") as string;
            if (!ValidId(treeId)) throw Input();
            if (method == "google.folder.select")
            {
                if (offer == null || offer.Id != treeId) throw Input();
                Location selected = offer;
                offer = null;
                Location current = Discover();
                selected.Require(current.Id, current.Directories);
                account.Select(selected.Id, selected.Directories);
                scan = null;
                ClearRead();
                return new Json { { "selected", true } };
            }
            if (account.FolderId != treeId) throw new DriveError("NotAllowedError", "Select this Google Drive notebook again.");
            if (method == "google.folder.scan")
            {
                scan = null;
                ClearRead();
                scan = ScanFolder();
                return scan.Metadata();
            }
            if (scan == null || scan.Id != Value(args, "scanId") as string) throw Conflict();
            scan.Root.Require(account.FolderId, account.Directories);
            if (method == "google.folder.validate")
            {
                Validate();
                return new Json { { "valid", true } };
            }
            string section = Value(args, "section") as string, name = Value(args, "name") as string;
            if (!ValidName(section, name)) throw Input();
            Entry prior;
            if (scan.Items[section].TryGetValue(name, out prior) && prior.Name != name) throw Conflict();
            switch (method)
            {
                case "google.folder.read": return Read(prior, section, args);
                case "google.folder.trash": return Trash(section, name, prior);
                case "google.folder.writeBegin":
                    int size = Number(args, "size");
                    if (section == "deleted" ? size != 0 : size == 0) throw Input();
                    if (prior != null) prior = Stat(prior, section);
                    pending = new Upload(section, name, scan.Root.Directories[section], size, prior);
                    return new Json { { "writeId", pending.Id } };
                default: throw new DriveError("NotSupportedError", "Unsupported Google Drive operation.");
            }
        }
    }
}

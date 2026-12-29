using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

[assembly: System.Reflection.AssemblyVersion("2.0.0.0")]
[assembly: System.Reflection.AssemblyInformationalVersion("2.0.0")]
[assembly: System.Reflection.AssemblyProduct("MultiBridge V2")]

static class Updates {
    const string Latest = "https://api.github.com/repos/A2Nzr21/Multibridge/releases/latest";
    const string Root = "https://github.com/A2Nzr21/Multibridge/releases/download/v2.0.1/";
    const string Cdn = "https://release-assets.githubusercontent.com/github-production-release-asset/123/abcd?sig=fixture";
    const string Tag = "v2.0.1";
    const string Exe = "MultiBridge-V2.exe";
    static readonly Version Installed = new Version(2, 0, 0, 0);
    static readonly byte[] Bytes = Encoding.UTF8.GetBytes("abc");
    const string Digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    const string Manifest = "{\"version\":\"2.0.1\",\"platform\":\"win-x64\",\"name\":\"MultiBridge-V2.exe\",\"size\":3,\"sha256\":\"" + Digest + "\"}";
    static RSA signer;
    static int passed;

    static void Assert(bool condition, string name) {
        if (!condition) throw new Exception(name);
        passed++;
    }

    static RSA PublicKey() {
        var key = new RSACng();
        key.ImportParameters(signer.ExportParameters(false));
        return key;
    }

    static byte[] Sign(byte[] bytes) {
        return signer.SignData(bytes, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
    }

    static Release Verify(string text, string tag = Tag, Version installed = null, byte[] signature = null) {
        byte[] body = Encoding.UTF8.GetBytes(text);
        using (var key = PublicKey()) return Release.Verify(body, signature ?? Sign(body), tag, installed ?? Installed, key);
    }

    static void Reject(string name, Action verify) {
        try { verify(); }
        catch (InvalidDataException) { passed++; return; }
        throw new Exception("Accepted " + name);
    }

    static void Verifier() {
        using (new ReleaseFeed()) { } // Production handler must construct without a network call.
        var valid = Verify(Manifest);
        Assert(valid.Version.Equals(new Version(2,0,1)) && valid.Tag == Tag && valid.Size == 3 && valid.Sha256 == Digest, "validNewer");
        Reject("wrongTag", () => Verify(Manifest, "v2.0.2"));
        Reject("wrongPlatform", () => Verify(Manifest.Replace("win-x64", "linux")));
        Reject("wrongName", () => Verify(Manifest.Replace(Exe, "Other.exe")));
        Reject("modifiedBody", () => Verify(Manifest + " ", signature: Sign(Encoding.UTF8.GetBytes(Manifest))));
        Reject("downgrade", () => Verify(Manifest, Tag, new Version(2,0,2)));
        Reject("same", () => Verify(Manifest, Tag, valid.Version));
        Reject("badDigest", () => Verify(Manifest.Replace(Digest, new string('x',64))));
        Reject("duplicate", () => Verify(Manifest.Replace("{", "{\"size\":2,")));
        Reject("invalid JSON", () => Verify(Manifest.Replace("}", ",}")));
        Reject("escaped duplicate", () => Verify(Manifest.Replace("{", "{\"s\\u0069ze\":3,")));
        Reject("unknown field", () => Verify(Manifest.Replace("{", "{\"extra\":true,")));
        Reject("trailing data", () => Verify(Manifest + "{}"));
        Reject("missing signature", () => Verify(Manifest, signature: new byte[0]));
        byte[] malformed = Encoding.UTF8.GetBytes(Manifest).Concat(new byte[] { 0xff }).ToArray();
        using (var key = PublicKey())
            Reject("invalid UTF-8", () => Release.Verify(malformed, Sign(malformed), Tag, Installed, key));
        Reject("manifest limit", () => Verify(Manifest.PadRight(4097)));
        foreach (var size in new[] { "0", "-1", "134217729", "3.0", "\"3\"", "3e0" })
            Reject("size " + size, () => Verify(Manifest.Replace(":3,", ":" + size + ",")));
        foreach (var v in new[] { "02.0.1", "2.0.1-rc", "2.0.1.0", "2.1", "2.0.1+build", " 2.0.1" })
            Reject(v, () => Verify(Manifest.Replace("2.0.1", v), "v" + v));
        byte[] copy = valid.Body;
        copy[0] = 0;
        Assert(valid.Body[0] == '{', "immutable body");
        using (var other = new RSACng())
            Reject("untrusted key", () => Release.Verify(valid.Body, valid.Signature, Tag, Installed, other));
    }

    static string Asset(string name) {
        return "{\"name\":\"" + name + "\",\"browser_download_url\":\"" + Root + name + "\"}";
    }
    static readonly string Metadata = "{\"draft\":false,\"prerelease\":false,\"tag_name\":\"v2.0.1\",\"assets\":[" +
        Asset(Exe) + "," + Asset("manifest.json") + "," + Asset("manifest.sig") + "]}";

    sealed class Stall : MemoryStream {
        readonly TaskCompletionSource<int> completion = new TaskCompletionSource<int>();
        public bool Reading, Closed;
        public override Task<int> ReadAsync(byte[] b, int start, int count, CancellationToken token) {
            Reading = true;
            return completion.Task; // Like Framework network streams that ignore the token after headers.
        }
        protected override void Dispose(bool disposing) {
            Closed = true;
            completion.TrySetCanceled();
            base.Dispose(disposing);
        }
    }

    sealed class Chunked : MemoryStream {
        public Chunked(byte[] data) : base(data) { }
        public override bool CanSeek { get { return false; } }
        public override Task<int> ReadAsync(byte[] b, int start, int count, CancellationToken token) {
            return base.ReadAsync(b, start, Math.Min(1024, count), token);
        }
    }

    sealed class Fixture : HttpMessageHandler {
        public readonly List<string> Requests = new List<string>();
        public string Json = Metadata, Redirect = Cdn;
        public int ExtraRedirects;
        public byte[] Binary = Bytes, Body = Encoding.UTF8.GetBytes(Manifest);
        public Stall Block;
        public string BlockUrl;
        public bool Offline, Hang, Loop, Corrupt, RedirectApi, UnknownLength;
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage message, CancellationToken token) {
            string url = message.RequestUri.OriginalString;
            Requests.Add(url);
            if (message.Headers.Authorization != null || message.Headers.Contains("Cookie")) throw new Exception("credentials");
            if (Offline) throw new HttpRequestException();
            if (Hang) await Task.Delay(Timeout.Infinite, token);
            if (url == BlockUrl) return new HttpResponseMessage { Content = new StreamContent(Block) };
            bool repeat = url == Redirect && ExtraRedirects > 0;
            if (repeat) ExtraRedirects--;
            if (url == Root + "manifest.json" || repeat || (Loop && url == Cdn) || (RedirectApi && url == Latest)) {
                var redirect = new HttpResponseMessage(HttpStatusCode.Found);
                redirect.Headers.Location = new Uri(Redirect, UriKind.RelativeOrAbsolute);
                return redirect;
            }
            byte[] data;
            if (url == Latest) data = Encoding.UTF8.GetBytes(Json);
            else if (url == Redirect) data = Body;
            else if (url == Root + "manifest.sig") data = Corrupt ? new byte[256] : Sign(Body);
            else if (url == Root + Exe) data = Binary;
            else throw new Exception("Unexpected request");
            if (UnknownLength) return new HttpResponseMessage { Content = new StreamContent(new Chunked(data)) };
            return new HttpResponseMessage { Content = new ByteArrayContent(data) };
        }
    }

    static ReleaseFeed Feed(Fixture fixture, int timeout = 10000) {
        return new ReleaseFeed(Installed, fixture, PublicKey, timeout);
    }
    static async Task CheckRejected(Fixture fixture, int requests, int timeout = 10000) {
        using (var feed = Feed(fixture, timeout)) {
            var result = await feed.CheckAsync(CancellationToken.None);
            Assert(result == null && fixture.Requests.Count == requests, "invalid check: " + fixture.Requests.Count);
        }
    }

    static async Task Checks() {
        foreach (string json in new[] { Metadata.Replace("draft\":false", "draft\":true"), Metadata.Replace("prerelease\":false", "prerelease\":true"),
                Metadata.Replace("false", "\"false\""), Metadata.Replace(Tag, "Releases"), Metadata.Replace(Tag, "v2.0.0"),
                Metadata.Replace(Tag, "v2.0.3-beta"), Metadata.Replace(Root, Root + "../v2.0.1/"), Metadata.Replace("github.com", "github.com.example"),
                Metadata.Replace(Root + Exe, Root + Exe + "?x"), Metadata.Replace(Asset(Exe), Asset(Exe) + "," + Asset(Exe)),
                Metadata.Replace(Asset(Exe), Asset("Other.exe")), Metadata.PadRight(262145), "{" })
            await CheckRejected(new Fixture { Json = json }, 1);
        foreach (string target in new[] { "http://release-assets.githubusercontent.com/a", "https://release-assets.githubusercontent.com.example/a",
                "https://x@release-assets.githubusercontent.com/a", "https://objects.githubusercontent.com:444/a", "https://github.com/other",
                Root + Exe, "/relative", Cdn + "#fragment", "https://release-assets.githubusercontent.com/unexpected" })
            await CheckRejected(new Fixture { Redirect = target }, 2);
        await CheckRejected(new Fixture { RedirectApi = true }, 1);
        await CheckRejected(new Fixture { Loop = true }, 7);
        var chain = new Fixture { ExtraRedirects = 4, Redirect = Cdn.Replace("release-assets.", "objects.") +
            "%2B%3D&se=2026-12-30T20%3A00%3A00Z&rscd=attachment%3B%20filename%3Dmanifest.json" };
        using (var feed = Feed(chain)) {
            var release = await feed.CheckAsync(CancellationToken.None);
            Assert(release != null && chain.Requests.Count == 8, "five approved CDN redirects with signed query");
        }
        await CheckRejected(new Fixture { UnknownLength = true, Json = Metadata.PadRight(262145) }, 1);
        await CheckRejected(new Fixture { UnknownLength = true, Body = new byte[4097] }, 3);
        await CheckRejected(new Fixture { Offline = true }, 1);
        await CheckRejected(new Fixture { Corrupt = true }, 4);
        await CheckRejected(new Fixture { Body = new byte[4097] }, 3);
        await CheckRejected(new Fixture { Hang = true }, 1, 150);
        var stall = new Stall();
        await CheckRejected(new Fixture { BlockUrl = Latest, Block = stall }, 1, 150);
        Assert(stall.Reading && stall.Closed, "timeout closes body");
        var connection = new Fixture { Hang = true };
        using (var feed = Feed(connection))
        using (var cancel = new CancellationTokenSource()) {
            var check = feed.CheckAsync(cancel.Token);
            cancel.Cancel();
            try { await check; throw new Exception("connection cancellation ignored"); }
            catch (OperationCanceledException) { Assert(connection.Requests.Count == 1, "cancel during connect"); }
        }
    }

    sealed class Progress : IProgress<int> {
        public int Last;
        public CancellationTokenSource CancelOnCompletion;
        public Action OnCompletion;
        public void Report(int value) {
            Last = value;
            if (value == 100 && OnCompletion != null) OnCompletion();
            if (value == 100 && CancelOnCompletion != null) CancelOnCompletion.Cancel();
        }
    }

    static async Task Downloads(string stage) {
        Func<string> next = () => Path.Combine(stage, Guid.NewGuid().ToString("N") + ".partial");
        var fixture = new Fixture { UnknownLength = true, Json = Metadata.Insert(1, "\"body\":\"notes\\n\\u00e9\",\"id\":3400000000,\"author\":{\"name\":null},") };
        using (var feed = Feed(fixture)) {
            var release = await feed.CheckAsync(CancellationToken.None);
            Assert(release != null && fixture.Requests.Count == 4 && !fixture.Requests.Contains(Root + Exe), "metadata only");
            var progress = new Progress();
            string path = await feed.DownloadAsync(release, next(), progress, CancellationToken.None);
            Assert(File.ReadAllBytes(path).SequenceEqual(Bytes) && progress.Last == 100, "verified download");
            using (var cancel = new CancellationTokenSource()) {
                progress.CancelOnCompletion = cancel;
                try {
                    await feed.DownloadAsync(release, next(), progress, cancel.Token);
                    throw new Exception("completion cancellation ignored");
                } catch (OperationCanceledException) { passed++; }
            }
            using (var cancel = new CancellationTokenSource()) {
                string locked = next();
                FileStream hold = null;
                var blocker = new Progress { CancelOnCompletion = cancel, OnCompletion = () => hold = File.OpenRead(locked) };
                try {
                    await feed.DownloadAsync(release, locked, blocker, cancel.Token);
                    throw new Exception("locked cancellation ignored");
                } catch (OperationCanceledException) { Assert(hold != null, "cleanup preserves cancellation"); }
                finally { if (hold != null) hold.Dispose(); File.Delete(locked); }
            }
            foreach (var bytes in new[] { new byte[3], new byte[2], new byte[4] }) {
                fixture.Binary = bytes;
                try {
                    await feed.DownloadAsync(release, next(), null, CancellationToken.None);
                    throw new Exception("bad digest, truncated or oversize accepted");
                } catch (InvalidDataException) { passed++; }
            }
            fixture.Block = new Stall();
            fixture.BlockUrl = Root + Exe;
            using (var cancel = new CancellationTokenSource(200)) {
                try {
                    await feed.DownloadAsync(release, next(), null, cancel.Token);
                    throw new Exception("cancellation ignored");
                } catch (OperationCanceledException) { Assert(fixture.Block.Reading && fixture.Block.Closed, "cancel closes body"); }
            }
            Assert(Directory.GetFiles(stage).Single() == path, "only successful download retained");
            File.Delete(path);
        }
    }

    const string Panel = "http://127.0.0.1:12345/";
    sealed class Transfer {
        public readonly TaskCompletionSource<string> Result = new TaskCompletionSource<string>();
        public CancellationToken Token;
        public IProgress<int> Progress;
        public readonly string Payload;
        public Transfer(string path) {
            Payload = path;
            File.WriteAllBytes(path, Bytes);
        }
        public string Complete() {
            Result.SetResult(Payload); // Deliberately succeed even after cancellation.
            return Payload;
        }
        public void Fail() {
            File.Delete(Payload);
            Result.SetException(new IOException("private detail"));
        }
    }

    sealed class FakeFeed : IReleaseFeed, IDisposable {
        public readonly Release Offer = Verify(Manifest);
        public readonly List<Transfer> Downloads = new List<Transfer>();
        public readonly TaskCompletionSource<Release> Check = new TaskCompletionSource<Release>();
        public int Checks;
        public bool Disposed;
        public CancellationToken Checking;
        public void Dispose() { Disposed = true; }
        public Task<Release> CheckAsync(CancellationToken token) {
            Checking = token;
            Checks++;
            return Check.Task;
        }
        public Task<string> DownloadAsync(Release release, string path, IProgress<int> progress, CancellationToken token) {
            if (release != Offer || token.IsCancellationRequested) throw new Exception("wrong approval");
            var transfer = new Transfer(path) { Progress = progress, Token = token };
            Downloads.Add(transfer);
            return transfer.Result.Task;
        }
    }

    static string Display(UpdateSession session) {
        string display = null;
        session.Publish(value => display = value);
        return display;
    }
    static void Notify(UpdateSession session, FakeFeed feed) {
        session.SetIdle(true);
        Assert(feed.Checks == 0, "no check without panel");
        session.Handle("ready");
        feed.Check.SetResult(feed.Offer);
        session.Handle("update");
        Assert(feed.Downloads.Count == 0 && Display(session) == "update:offer:2.0.1:0", "approval requires displayed offer");
    }

    static void Consent(string root) {
        var feed = new FakeFeed();
        using (var session = new UpdateSession(feed, root, Panel)) {
            session.Receive(Panel + "other", "\"ready\"");
            session.SetIdle(true);
            Assert(feed.Checks == 0, "untrusted ready");
            session.SetIdle(false);
            session.Receive(Panel, "\"ready\"");
            foreach (var state in new[] { "starting", "waiting", "running", "starting", "unknown", "stopped " }) {
                session.Record("MB_STATE:" + state);
                session.Handle("update");
                Assert(feed.Checks == 0 && feed.Downloads.Count == 0, "busy or unknown " + state);
            }
            session.Record("MB_STATE:stopped");
            feed.Check.SetResult(feed.Offer);
            Assert(Display(session) == "update:offer:2.0.1:0", "disconnected shows version only");
            foreach (var source in new[] { Panel + "?x", Panel + "path", "http://localhost:12345/", "http://127.0.0.1:12346/", null })
                session.Receive(source, "\"update\"");
            foreach (var message in new[] { "update", "\"UPDATE\"", "\"update:2.0.2\"", "{\"action\":\"update\"}" })
                session.Receive(Panel, message);
            session.PanelLoading();
            session.Handle("update");
            session.Handle("ready");
            Assert(Display(session) == "update:offer:2.0.1:0" && feed.Downloads.Count == 0, "reload and bad origins do not approve");
            session.Receive(Panel, "\"later\"");
            session.PanelLoading();
            session.Handle("ready");
            session.SetIdle(false);
            session.SetIdle(true);
            session.Handle("update");
            Assert(Display(session) == "update:hidden" && feed.Checks == 1 && feed.Downloads.Count == 0, "Later survives reload and play");
            Assert(session.TakeApprovedOnExit() == null, "Later cannot install");
        }
        Assert(feed.Disposed, "feed owned by session");
    }

    static void Interruption(string root) {
        var feed = new FakeFeed();
        using (var session = new UpdateSession(feed, root, Panel)) {
            session.Handle("ready");
            session.SetIdle(true);
            session.Receive(Panel, "\"cancel\""); // Panel lost its event stream while checking.
            feed.Check.SetResult(feed.Offer);
            Assert(feed.Checking.IsCancellationRequested && Display(session) == "update:hidden", "unavailable panel cancels check");
        }
        feed = new FakeFeed();
        using (var session = new UpdateSession(feed, root, Panel)) {
            Notify(session, feed);
            session.Handle("cancel");
            session.Handle("update");
            Assert(feed.Downloads.Count == 0 && Display(session) == "update:hidden", "lost stream revokes displayed offer");
            session.Handle("ready");
            Assert(Display(session) == "update:offer:2.0.1:0", "restored stream resynchronizes offer");
        }
        feed = new FakeFeed();
        using (var session = new UpdateSession(feed, root, Panel)) {
            session.Handle("ready");
            Assert(feed.Checks == 0, "initial unknown");
            session.SetIdle(true);
            session.SetIdle(false);
            session.SetIdle(true);
            feed.Check.SetResult(feed.Offer);
            Assert(feed.Checking.IsCancellationRequested && feed.Checks == 1 && Display(session) == "update:hidden", "stale metadata ignored");
        }
        feed = new FakeFeed();
        using (var session = new UpdateSession(feed, root, Panel)) {
            Notify(session, feed);
            session.Receive(Panel, "\"update\"");
            session.Handle("update");
            var first = feed.Downloads.Single();
            first.Progress.Report(42);
            session.PanelLoading();
            session.Handle("ready");
            Assert(Display(session) == "update:downloading:2.0.1:42", "reload retains progress");
            session.Record("MB_STATE:starting");
            Assert(first.Token.IsCancellationRequested && Display(session) == "update:hidden", "play aborts transfer");
            session.Handle("update");
            session.SetIdle(true);
            Assert(feed.Downloads.Count == 1 && Display(session) == "update:offer:2.0.1:0", "ask again after play");
            session.Handle("update");
            string stale = first.Complete();
            first.Progress.Report(67);
            Assert(!File.Exists(stale) && Display(session) == "update:downloading:2.0.1:0", "late success and progress discarded");
            feed.Downloads[1].Fail();
            session.Handle("ready");
            Assert(feed.Downloads.Count == 2 && Display(session) == "update:failed:2.0.1:0", "failure needs new click");
            session.Handle("update");
            var retry = feed.Downloads[2];
            retry.Token.Register(() => retry.Complete());
            session.Receive(Panel, "\"cancel\"");
            session.Handle("update");
            Assert(retry.Token.IsCancellationRequested && !File.Exists(retry.Result.Task.Result), "cancel invalidates before callback");
            Assert(feed.Downloads.Count == 3 && session.TakeApprovedOnExit() == null, "canceled retry cannot install");
        }
    }

    static async Task ExitCases(string root) {
        foreach (var action in new[] { "cancel", "crash", "eof", "exit" }) {
            var feed = new FakeFeed();
            using (var session = new UpdateSession(feed, root, Panel)) {
                Notify(session, feed);
                session.Handle("update");
                string path = feed.Downloads.Single().Complete();
                session.SetIdle(false);
                Assert(File.Exists(path) && Display(session) == "update:hidden", "playing preserves verified bytes");
                session.SetIdle(true);
                session.Handle("ready");
                Assert(Display(session) == "update:staged:2.0.1:100", "ready on exit");
                if (action == "cancel") session.Handle("cancel");
                if (action == "crash") session.Dispose();
                if (action == "eof") await session.MonitorAsync(new StringReader("MB_STATE:stopped\n"));
                ApprovedUpdate result = session.TakeApprovedOnExit();
                if (action == "exit") {
                    Assert(result.Release == feed.Offer && result.Path == path && File.Exists(path), "only exact approved release handed off");
                    result.Dispose();
                    Assert(!File.Exists(path), "released handoff cleans its payload");
                } else Assert(result == null && !File.Exists(path), "abandon " + action);
                Assert(session.TakeApprovedOnExit() == null, "no replay");
            }
        }
        var late = new FakeFeed();
        using (var session = new UpdateSession(late, root, Panel)) {
            Notify(session, late);
            session.Handle("update");
            await session.MonitorAsync(new StringReader(""));
            var transfer = late.Downloads.Single();
            Assert(transfer.Token.IsCancellationRequested && !File.Exists(transfer.Complete()), "loss cancels transfer and cleans late file");
            Assert(session.TakeApprovedOnExit() == null, "no install after service loss");
        }
    }

    // Exit without disposing the session so the OS alone releases its handles.
    static void Abandon(string root, string state) {
        var feed = new FakeFeed();
        var session = new UpdateSession(feed, root, Panel);
        Notify(session, feed);
        session.Handle("update");
        if (state == "staged") {
            feed.Downloads.Single().Complete();
            Assert(Display(session) == "update:staged:2.0.1:100", "child staged download");
        }
        GC.KeepAlive(session);
    }

    static string Orphan(string root, string state) {
        var start = new System.Diagnostics.ProcessStartInfo(typeof(Updates).Assembly.Location,
            "\"" + root + "\" " + state) { UseShellExecute = false, CreateNoWindow = true };
        using (var child = System.Diagnostics.Process.Start(start)) {
            Assert(child.WaitForExit(5000) && child.ExitCode == 0, "isolated " + state + " child exited");
        }
        string folder = Directory.GetDirectories(Path.Combine(root, "Updates")).Single();
        return Directory.GetFiles(folder, "*.partial").Single();
    }

    static void Launch(string root) {
        var feed = new FakeFeed();
        using (var session = new UpdateSession(feed, root, Panel)) {
            session.SetIdle(false);
            session.StartupCleanup.GetAwaiter().GetResult();
            Assert(feed.Checks == 0 && session.TakeApprovedOnExit() == null, "cleanup cannot recover consent");
        }
    }

    static void OrphanedDownloads(string stage) {
        foreach (string state in new[] { "partial", "staged" }) {
            string root = Path.Combine(stage, state);
            string path = Orphan(root, state);
            Launch(root);
            Assert(!Directory.Exists(Path.GetDirectoryName(path)), "startup reclaims abandoned " + state);
        }
    }

    static void LockedOrphan(string root) {
        string path = Orphan(root, "partial");
        using (File.Open(path, FileMode.Open, FileAccess.Read, FileShare.None)) {
            Launch(root);
            Assert(File.Exists(path), "locked orphan survives cleanup");
        }
        Launch(root);
        Assert(!Directory.Exists(Path.GetDirectoryName(path)), "unlocked orphan retried on later launch");
    }

    static void BoundedSweep(string root) {
        // Keep more than one pass of genuine ownership records, without
        // depending on the filesystem's enumeration order.
        var locks = new List<FileStream>();
        try {
            for (int i = 0; i < 66; i++) {
                using (var stage = new UpdateStage(Path.Combine(root, "Updates"))) {
                    locks.Add(File.Open(stage.Payload, FileMode.CreateNew, FileAccess.Write, FileShare.None));
                }
            }
        } finally { foreach (var file in locks) file.Dispose(); }
        string updates = Path.Combine(root, "Updates");
        Launch(root);
        int remaining = Directory.GetDirectories(updates).Length;
        Assert(remaining >= 2 && remaining < 66, "one launch limits cleanup work");
        Launch(root);
        Assert(Directory.GetDirectories(updates).Length < remaining, "subsequent launch continues cleanup");
    }

    static void ConcurrentHandoff(string root) {
        var feed = new FakeFeed();
        using (var session = new UpdateSession(feed, root, Panel)) {
            Notify(session, feed);
            session.Handle("update");
            var transfer = feed.Downloads.Single();
            Launch(root);
            Assert(File.Exists(transfer.Payload), "live partial protected even when closed");
            string folder = Path.GetDirectoryName(transfer.Payload);
            try {
                Directory.Move(folder, folder + "-moved");
                throw new Exception("active staging directory was replaceable");
            } catch (IOException) { passed++; }
            string path = transfer.Complete();
            Launch(root);
            Assert(File.Exists(path), "concurrent launch preserves staged approval");
            var approved = session.TakeApprovedOnExit();
            Launch(root);
            Assert(approved.Path == path && File.Exists(path), "approval owns lease across session disposal");
            using (File.Open(approved.LeasePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)) {
                approved.Dispose(); // Acknowledged helper keeps the marker open after the parent exits.
                Launch(root);
                Assert(File.ReadAllBytes(path).SequenceEqual(Bytes), "helper retains staging without parent");
            }
            Launch(root);
            Assert(!File.Exists(path), "abandoned helper staging reclaimed");
        }
    }

    static void UnrelatedFiles(string root) {
        string path = Orphan(root, "partial");
        string folder = Path.GetDirectoryName(path), updates = Path.GetDirectoryName(folder);
        string marker = Directory.GetFiles(folder).Single(file => file != path);
        byte[] proof = File.ReadAllBytes(marker);
        string legacy = Directory.CreateDirectory(Path.Combine(updates, Guid.NewGuid().ToString("N"))).FullName;
        string unknown = Path.Combine(legacy, Path.GetFileName(legacy) + ".partial");
        string loose = Path.Combine(updates, Exe);
        string extra = Path.Combine(folder, Guid.NewGuid().ToString("N") + ".partial");
        foreach (string file in new[] { loose, unknown, extra }) File.WriteAllBytes(file, Bytes);
        Launch(root);
        Assert(File.Exists(path) && File.Exists(extra) && File.Exists(marker), "extra payload makes ownership ambiguous");
        Assert(File.Exists(unknown) && File.Exists(loose), "unmarked and unrelated files survive");
        File.Delete(extra);
        File.WriteAllBytes(marker, new byte[proof.Length]);
        Launch(root);
        Assert(File.Exists(path) && File.Exists(marker), "invalid marker ignored");
        File.WriteAllBytes(marker, proof);
        File.WriteAllBytes(Path.Combine(legacy, Path.GetFileName(marker)), proof);
        Launch(root);
        Assert(!File.Exists(path) && File.Exists(unknown), "marker proof bound to its own directory");
    }

    [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
    static extern bool CreateHardLink(string link, string target, IntPtr security);

    static void AmbiguousLinks(string root) {
        string path = Orphan(root, "partial");
        string folder = Path.GetDirectoryName(path);
        string marker = Directory.GetFiles(folder).Single(file => file != path);
        string other = Path.Combine(root, "other");
        foreach (string file in new[] { path, marker }) {
            Assert(CreateHardLink(other, file, IntPtr.Zero), "temporary hard link created");
            Launch(root);
            Assert(File.Exists(path) && File.Exists(marker) && File.Exists(other), "multiply linked entry preserved");
            File.Delete(other);
        }
        string nested = Directory.CreateDirectory(Path.Combine(folder, "unknown")).FullName;
        File.WriteAllBytes(Path.Combine(nested, Exe), Bytes);
        Launch(root);
        Assert(File.Exists(Path.Combine(nested, Exe)) && File.Exists(path), "mixed directory never recursively cleaned");
    }

    static void Junctions(string root) {
        string path = Orphan(root, "partial");
        string folder = Path.GetDirectoryName(path);
        foreach (string link in new[] { folder, Path.GetDirectoryName(folder), root }) {
            string target = link + "-outside";
            Directory.Move(link, target);
            try {
                var start = new System.Diagnostics.ProcessStartInfo("cmd.exe",
                    "/d /c mklink /J \"" + link + "\" \"" + target + "\"") {
                    UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true
                };
                using (var child = System.Diagnostics.Process.Start(start)) {
                    Assert(child.WaitForExit(5000) && child.ExitCode == 0, "temporary junction created");
                }
                Launch(root);
                Assert(File.Exists(target + path.Substring(link.Length)), "cleanup skips junction " + Path.GetFileName(link));
            } finally {
                if (Directory.Exists(link)) Directory.Delete(link, false);
                Directory.Move(target, link);
            }
        }
    }

    static async Task Run(string stage) {
        OrphanedDownloads(stage);
        LockedOrphan(Path.Combine(stage, "locked"));
        BoundedSweep(Path.Combine(stage, "bounded"));
        ConcurrentHandoff(Path.Combine(stage, "concurrent"));
        UnrelatedFiles(Path.Combine(stage, "unrelated"));
        AmbiguousLinks(Path.Combine(stage, "links"));
        Junctions(Path.Combine(stage, "junctions"));
        Verifier();
        await Checks();
        await Downloads(Directory.CreateDirectory(Path.Combine(stage, "stage")).FullName);
        Consent(stage);
        Interruption(stage);
        await ExitCases(stage);
    }

    static int Main(string[] args) {
        try {
            using (signer = new RSACng(2048)) {
                if (args.Length == 2) {
                    Abandon(args[0], args[1]);
                    return 0;
                }
                Task run = Run(args[0]);
                if (Task.WhenAny(run, Task.Delay(20000)).Result != run) throw new Exception("fixture timeout");
                run.GetAwaiter().GetResult();
            }
            Console.WriteLine("PASS: {0} offline update assertions", passed);
            return 0;
        } catch (Exception error) { Console.Error.WriteLine(error); return 1; }
    }
}

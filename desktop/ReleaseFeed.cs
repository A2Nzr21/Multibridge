using System;
using System.Collections.Generic;
using System.IO;
using System.Net.Http;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

interface IReleaseFeed {
    Task<Release> CheckAsync(CancellationToken token);
    Task<string> DownloadAsync(Release release, string path, IProgress<int> progress, CancellationToken token);
}

sealed class ReleaseFeed : IReleaseFeed, IDisposable {
    const string Latest = "https://api.github.com/repos/A2Nzr21/Multibridge/releases/latest";
    const string Downloads = "https://github.com/A2Nzr21/Multibridge/releases/download/";
    const string Manifest = "manifest.json", Signature = "manifest.sig";
    const int MaxMetadata = 256 * 1024;
    readonly HttpClient client;
    readonly Version installed;
    readonly Func<RSA> openKey;
    readonly int checkTimeout;

    public ReleaseFeed() : this(typeof(ReleaseFeed).Assembly.GetName().Version, new HttpClientHandler {
        AllowAutoRedirect = false, UseCookies = false, UseDefaultCredentials = false, UseProxy = false,
        SslProtocols = SslProtocols.Tls12
    }, UpdateKey.Open, 10000) { }

    internal ReleaseFeed(Version installed, HttpMessageHandler handler, Func<RSA> openKey, int checkTimeout) {
        this.installed = installed;
        this.openKey = openKey;
        this.checkTimeout = checkTimeout;
        client = new HttpClient(handler) { Timeout = Timeout.InfiniteTimeSpan };
        client.DefaultRequestHeaders.UserAgent.ParseAdd("MultiBridge-V2/" + installed);
    }

    public void Dispose() { client.Dispose(); }

    string ReleaseTag(byte[] metadata) {
        var info = ReleaseJson.Parse(metadata);
        if (!false.Equals(info.Get("draft")) || !false.Equals(info.Get("prerelease"))) throw new InvalidDataException();
        string tag = info.Text("tag_name");
        Release.Newer(tag, installed);
        var assets = info.Get("assets") as List<object>;
        if (assets == null) throw new InvalidDataException();
        var missing = new HashSet<string> { Manifest, Signature, Release.AssetName };
        foreach (var item in assets) {
            var asset = item as ReleaseJson;
            if (asset == null) throw new InvalidDataException();
            string name = asset.Text("name");
            if (!missing.Remove(name) || asset.Text("browser_download_url") != Downloads + tag + "/" + name)
                throw new InvalidDataException("Unexpected release asset.");
        }
        if (missing.Count != 0) throw new InvalidDataException();
        return tag;
    }

    public async Task<Release> CheckAsync(CancellationToken token) {
        using (var deadline = CancellationTokenSource.CreateLinkedTokenSource(token)) {
            deadline.CancelAfter(checkTimeout);
            try {
                var metadata = await ReadAsync(Latest, MaxMetadata, deadline.Token).ConfigureAwait(false);
                string tag = ReleaseTag(metadata);
                string root = Downloads + tag + "/";
                var body = await ReadAsync(root + Manifest, Release.MaxManifest, deadline.Token).ConfigureAwait(false);
                using (var key = openKey()) {
                    var proof = await ReadAsync(root + Signature, key.KeySize / 8, deadline.Token).ConfigureAwait(false);
                    var release = Release.Verify(body, proof, tag, installed, key);
                    deadline.Token.ThrowIfCancellationRequested();
                    return release;
                }
            } catch (Exception e) {
                token.ThrowIfCancellationRequested();
                if (e is IOException || e is InvalidDataException || e is HttpRequestException ||
                    e is OperationCanceledException || e is CryptographicException || e is ObjectDisposedException) return null;
                throw;
            }
        }
    }

    async Task<byte[]> ReadAsync(string url, int limit, CancellationToken token) {
        using (var data = new MemoryStream()) {
            await TransferAsync(url, data, limit, null, token).ConfigureAwait(false);
            return data.ToArray();
        }
    }

    public async Task<string> DownloadAsync(Release release, string path, IProgress<int> progress, CancellationToken token) {
        string url = Downloads + release.Tag + "/" + Release.AssetName;
        using (var deadline = CancellationTokenSource.CreateLinkedTokenSource(token)) {
            deadline.CancelAfter(TimeSpan.FromMinutes(10));
            token.ThrowIfCancellationRequested();
            var file = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 65536, true);
            try {
                using (file) {
                    await TransferAsync(url, file, release.Size, progress, deadline.Token).ConfigureAwait(false);
                    release.VerifyAsset(file);
                }
                deadline.Token.ThrowIfCancellationRequested();
                if (progress != null) progress.Report(100);
                deadline.Token.ThrowIfCancellationRequested();
                return path;
            } catch {
                // The owner can retry cleanup if the partial file is still in use.
                try { File.Delete(path); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
                token.ThrowIfCancellationRequested();
                throw;
            }
        }
    }

    // Require an absolute GitHub release CDN path. Never resolve relative redirects,
    // accept another github.com route, or follow redirects from the API itself.
    static bool Approved(Uri uri) {
        return uri != null && uri.IsAbsoluteUri && uri.Scheme == "https" && uri.IsDefaultPort &&
            uri.UserInfo == "" && uri.Fragment == "" && uri.IsWellFormedOriginalString() &&
            (uri.Host == "release-assets.githubusercontent.com" || uri.Host == "objects.githubusercontent.com") &&
            Regex.IsMatch(uri.OriginalString, @"\Ahttps://[a-z.-]+/github-production-release-asset/[0-9]+/[a-zA-Z0-9_-]+(?:\?[^#\s]*)?\z");
    }

    async Task TransferAsync(string url, Stream output, int limit, IProgress<int> progress, CancellationToken token) {
        Uri next = new Uri(url);
        for (int hops = 0; ; hops++) {
            token.ThrowIfCancellationRequested();
            using (var response = await client.GetAsync(next, HttpCompletionOption.ResponseHeadersRead, token).ConfigureAwait(false)) {
                int status = (int)response.StatusCode;
                if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                    next = response.Headers.Location;
                    if (url == Latest || hops >= 5 || !Approved(next)) throw new InvalidDataException("Invalid release redirect.");
                    continue;
                }
                if (status != 200 || response.Content == null || response.Content.Headers.ContentLength > limit)
                    throw new InvalidDataException("Invalid release response.");
                // Framework's HttpClient cancellation ends at headers with ResponseHeadersRead.
                // Close the response too, so a stalled network read is interrupted on cancellation.
                using (token.Register(response.Dispose))
                using (var input = await response.Content.ReadAsStreamAsync().ConfigureAwait(false)) {
                    await CopyAsync(input, output, limit, progress, token).ConfigureAwait(false);
                }
                return;
            }
        }
    }

    static async Task CopyAsync(Stream input, Stream output, int limit, IProgress<int> progress, CancellationToken token) {
        byte[] buffer = new byte[Math.Min(65536, limit + 1)];
        int count = 0, last = -1;
        while (true) {
            token.ThrowIfCancellationRequested();
            int read = await input.ReadAsync(buffer, 0, Math.Min(buffer.Length, limit - count + 1), token).ConfigureAwait(false);
            if (read == 0) break;
            count += read;
            if (count > limit) throw new InvalidDataException("Release response too large.");
            await output.WriteAsync(buffer, 0, read, token).ConfigureAwait(false);
            int percent = (int)(count * 99L / limit);
            if (progress != null && percent != last) progress.Report(percent);
            last = percent;
        }
        token.ThrowIfCancellationRequested();
    }
}

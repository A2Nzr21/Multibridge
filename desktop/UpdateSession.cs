using System;
using System.Globalization;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

// Keep this owner alive through helper acknowledgement. Before acknowledging,
// the helper must hold LeasePath open for read with FileShare.ReadWrite (no
// Delete) until finished. Dispose on abandonment or after that overlap begins.
sealed class ApprovedUpdate : IDisposable {
    public readonly Release Release;
    readonly UpdateStage stage;
    public string Path { get { return stage.Payload; } }
    public string LeasePath { get { return stage.LeasePath; } }

    internal ApprovedUpdate(Release release, UpdateStage stage) {
        Release = release;
        this.stage = stage;
    }

    public void Dispose() { stage.Dispose(); }
}

// The stdout reader and feed run independently of the WebView message loop.
// Only the native reader can grant idle. Queued UI work always reads current state.
sealed class UpdateSession : IDisposable {
    readonly object gate = new object();
    readonly IReleaseFeed feed;
    readonly string updates, panel;
    internal readonly Task StartupCleanup;
    bool idle, ready, checkedOnce, closed, failed;
    Release release, displayed;
    ApprovedUpdate staged;
    CancellationTokenSource operation;
    int percent;
    public event Action Changed;

    public UpdateSession(IReleaseFeed feed, string root, string panel) {
        this.feed = feed;
        this.panel = panel;
        updates = Path.Combine(root, "Updates");
        StartupCleanup = Task.Run(() => UpdateStage.Sweep(updates));
    }

    public async Task<bool> MonitorAsync(TextReader output) {
        try {
            string line;
            while ((line = await output.ReadLineAsync().ConfigureAwait(false)) != null) Record(line);
            return true;
        } catch (IOException) { return false; }
          catch (ObjectDisposedException) { return false; }
        finally { Dispose(); }
    }

    internal void Record(string line) { SetIdle(line == "MB_STATE:stopped"); }

    public void SetIdle(bool value) {
        lock (gate) {
            if (closed || idle == value) return;
            idle = value;
            displayed = null;
            if (!idle) StopOperation();
            else CheckOnce();
            Notify();
        }
    }

    public void PanelLoading() {
        lock (gate) {
            ready = false;
            displayed = null;
        }
    }

    public void Receive(string source, string json) {
        if (source != panel) return;
        switch (json) {
            case "\"ready\"": Handle("ready"); break;
            case "\"later\"": Handle("later"); break;
            case "\"update\"": Handle("update"); break;
            case "\"cancel\"": Handle("cancel"); break;
        }
    }

    public void Handle(string action) {
        lock (gate) {
            if (closed) return;
            if (action == "ready") {
                ready = true;
                CheckOnce();
            } else if (action == "cancel") {
                // The panel also sends cancel on stream loss. Revoke the displayed
                // choice until a fresh ready, even if no transfer has started.
                ready = false;
                displayed = null;
                if (operation != null || staged != null) release = null;
                StopOperation();
                if (staged != null) staged.Dispose();
                staged = null;
            } else if (idle && ready && displayed != null && displayed == release) {
                if (action == "later") displayed = release = null;
                else if (action == "update") {
                    displayed = null;
                    failed = false;
                    operation = new CancellationTokenSource();
                    DownloadAsync(operation, release);
                } else return;
            } else return;
            Notify();
        }
    }

    void Notify() {
        var changed = Changed;
        if (changed != null) changed();
    }

    // Called on the UI thread. A click is valid only after the exact verified
    // offer (including a retry) was sent to the current ready document.
    public void Publish(Action<string> send) {
        lock (gate) {
            displayed = null;
            if (closed || !idle || !ready || release == null) {
                send("update:hidden");
                return;
            }
            string phase = staged != null ? "staged" : operation != null ? "downloading" : failed ? "failed" : "offer";
            send("update:" + phase + ":" + release.Version + ":" + percent.ToString(CultureInfo.InvariantCulture));
            if (operation == null && staged == null) displayed = release;
        }
    }

    void CheckOnce() {
        if (!idle || !ready || checkedOnce) return;
        checkedOnce = true;
        operation = new CancellationTokenSource();
        CheckAsync(operation);
    }

    async void CheckAsync(CancellationTokenSource current) {
        Release result = null;
        try { result = await feed.CheckAsync(current.Token).ConfigureAwait(false); }
        catch (Exception) { /* Unavailable or invalid metadata is silent. */ }
        lock (gate) {
            if (operation != current) return;
            operation = null;
            current.Dispose();
            release = result;
            Notify();
        }
    }

    sealed class Progress : IProgress<int> {
        readonly Action<int> report;
        public Progress(Action<int> report) { this.report = report; }
        public void Report(int value) { report(value); }
    }

    async void DownloadAsync(CancellationTokenSource current, Release approved) {
        UpdateStage stage = null;
        bool verified = false;
        try {
            stage = new UpdateStage(updates);
            var progress = new Progress(value => {
                lock (gate) {
                    if (operation != current || value <= percent || value >= 100) return;
                    percent = value;
                    Notify();
                }
            });
            string path = await feed.DownloadAsync(approved, stage.Payload, progress, current.Token).ConfigureAwait(false);
            verified = path == stage.Payload;
        } catch (Exception) { /* Never forward network or filesystem details. */ }
        lock (gate) {
            if (stage != null && (!verified || operation != current)) stage.Dispose();
            if (operation != current) return;
            operation = null;
            current.Dispose();
            failed = !verified;
            percent = failed ? 0 : 100;
            if (!failed) staged = new ApprovedUpdate(approved, stage);
            Notify();
        }
    }

    void StopOperation() {
        var old = operation;
        if (old == null) return;
        operation = null; // Cancel may synchronously invoke even a successful completion.
        percent = 0;
        try { old.Cancel(); }
        catch (AggregateException) { /* Still invalidated. */ }
        finally { old.Dispose(); }
    }

    // The launcher may transfer ownership once, only on normal user exit.
    public ApprovedUpdate TakeApprovedOnExit() {
        lock (gate) {
            var result = staged;
            staged = null;
            Dispose();
            return result;
        }
    }

    public void Dispose() {
        lock (gate) {
            if (closed) return;
            closed = true;
            StopOperation();
            if (staged != null) staged.Dispose();
            staged = null;
            displayed = release = null;
            var disposable = feed as IDisposable;
            if (disposable != null) disposable.Dispose();
            Notify();
        }
    }
}

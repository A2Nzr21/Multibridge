using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

static class Launcher {
    static readonly string Root = UpdatePaths.Root;
    static string runtime;
    [DllImport("kernel32.dll")] static extern bool AttachConsole(uint id);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] data, int size);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    static string Unpack() {
        Assembly assembly = Assembly.GetExecutingAssembly();
        string key = assembly.GetManifestResourceNames().Single();
        string folder = Path.Combine(Root, key);
        if (Directory.Exists(folder)) return folder;
        string temp = Path.Combine(Root, Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(temp);
        try {
            using (var data = assembly.GetManifestResourceStream(key))
            using (var zip = new ZipArchive(data, ZipArchiveMode.Read)) zip.ExtractToDirectory(temp);
            try { Directory.Move(temp, folder); }
            catch (IOException) { if (!Directory.Exists(folder)) throw; }
        } finally { if (Directory.Exists(temp)) Directory.Delete(temp, true); }
        return folder;
    }

    static Assembly Resolve(object sender, ResolveEventArgs args) {
        string name = new AssemblyName(args.Name).Name;
        if (name != "Microsoft.Web.WebView2.Core" && name != "Microsoft.Web.WebView2.WinForms") return null;
        return Assembly.LoadFrom(Path.Combine(runtime, name + ".dll"));
    }

    static string Quote(string value) {
        return "\"" + Regex.Replace(value, "(\\\\*)\"", "$1$1\\\"").TrimEnd('\\') +
            new string('\\', 2 * (value.Length - value.TrimEnd('\\').Length)) + "\"";
    }

    static Process Start(string[] args, bool gui, IntPtr job) {
        var info = new ProcessStartInfo(Path.Combine(runtime, "node.exe"));
        info.Arguments = Quote(Path.Combine(runtime,"multibridge.js")) + " " + string.Join(" ", args.Select(Quote));
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.RedirectStandardInput = gui;
        info.RedirectStandardOutput = info.RedirectStandardError = true;
        if (gui) info.EnvironmentVariables["MB_DESKTOP"] = "1";
        var child = Process.Start(info);
        if (!AssignProcessToJobObject(job,child.Handle)) {
            child.Kill(); throw new Exception("Windows could not manage the MultiBridge process.");
        }
        return child;
    }

    static int RunCli(Process child) {
        var stdout = child.StandardOutput.BaseStream.CopyToAsync(Console.OpenStandardOutput());
        var stderr = child.StandardError.BaseStream.CopyToAsync(Console.OpenStandardError());
        child.WaitForExit(); Task.WaitAll(stdout, stderr);
        return child.ExitCode;
    }

    [STAThread] static int Main(string[] args) {
        bool gui = args.Length == 0 || args[0] == "gui";
        if (!gui) AttachConsole(uint.MaxValue);
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        try {
            UpdateHandoff.Register();
            // x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION: LimitFlags at offset 16.
            byte[] limits = new byte[144];
            BitConverter.GetBytes(0x2000).CopyTo(limits,16); // KILL_ON_JOB_CLOSE
            if (job == IntPtr.Zero || !SetInformationJobObject(job,9,limits,limits.Length))
                throw new Exception("Windows could not initialize process cleanup.");
            runtime = Unpack();
            AppDomain.CurrentDomain.AssemblyResolve += Resolve;
            using (var child = Start(gui ? new[]{"gui"} : args, gui, job)) {
                if (!gui) return RunCli(child);
                SetProcessDPIAware(); Application.EnableVisualStyles();
                return ShowWindow(child, job);
            }
        } catch (Exception e) {
            if (gui) MessageBox.Show(e.GetBaseException().Message,"MultiBridge",MessageBoxButtons.OK,MessageBoxIcon.Error);
            else Console.Error.WriteLine(e.Message);
            return 1;
        } finally { if (job != IntPtr.Zero) CloseHandle(job); }
    }

    static int ShowWindow(Process child, IntPtr job) {
        var error = child.StandardError.ReadToEndAsync();
        var line = child.StandardOutput.ReadLineAsync();
        if (!line.Wait(15000)) throw new Exception("MultiBridge took too long to start.");
        if (line.Result == null) throw new Exception("MultiBridge failed to start. " + error.Result);
        var match = Regex.Match(line.Result, @"^Multibridge listening at (http://127\.0\.0\.1:\d+/)$");
        if (!match.Success) throw new Exception("Unexpected control server address.");
        string url = match.Groups[1].Value;
        using (var updates = new UpdateSession(new ReleaseFeed(), Root, url))
        using (var window = new BridgeWindow()) {
            var monitor = updates.MonitorAsync(child.StandardOutput);
            var reason = CloseReason.None;
            window.FormClosed += (sender, e) => { reason = e.CloseReason; };
            window.Shown += async delegate {
                try { await LoadPanel(window, url, updates, child); }
                catch (Exception e) {
                    updates.Dispose();
                    if (window.IsDisposed) return;
                    MessageBox.Show(window,"Check the Microsoft Edge WebView2 Runtime.\n"+e.GetBaseException().Message,"MultiBridge");
                    Environment.ExitCode=1;window.Close();
                }
            };
            child.SynchronizingObject = window;
            child.Exited += delegate {
                updates.Dispose();
                if(!window.IsDisposed) { Environment.ExitCode=1; window.Close(); }
            };
            child.EnableRaisingEvents = true;
            Application.Run(window);
            child.EnableRaisingEvents = false;
            if (monitor.IsFaulted) Environment.ExitCode = 1;
            if (Environment.ExitCode == 0) {
                using (var update = UpdateHandoff.Shutdown(reason, updates, child, monitor, job)) {
                    if (update != null) new UpdateHandoff(runtime).Begin(update);
                }
            }
        }
        return Environment.ExitCode;
    }

    static void BindUpdates(Form window, CoreWebView2 web, string url, UpdateSession updates, Process child) {
        web.NavigationStarting += (s,e) => {
            e.Cancel = e.Uri != url;
            if (!e.Cancel) updates.PanelLoading();
        };
        web.ProcessFailed += (s,e) => updates.Dispose();
        web.WebMessageReceived += (s,e) => {
            if (window.IsDisposed || e.Source != url || web.Source != url) return;
            if (child.HasExited) { updates.Dispose(); return; }
            updates.Receive(e.Source, e.WebMessageAsJson);
        };
        Action publish = delegate {
            if (window.IsDisposed) return;
            try {
                if (web.Source == url) updates.Publish(web.PostWebMessageAsString);
            } catch (InvalidOperationException) { updates.Dispose(); }
              catch (COMException) { updates.Dispose(); }
        };
        updates.Changed += delegate {
            try { window.BeginInvoke(publish); }
            catch (InvalidOperationException) { /* The form has closed. */ }
        };
    }

    static async Task LoadPanel(Form window, string url, UpdateSession updates, Process child) {
        CoreWebView2Environment.SetLoaderDllFolderPath(runtime);
        var view = new WebView2 { Dock=DockStyle.Fill, DefaultBackgroundColor=window.BackColor };
        window.Controls.Add(view);
        var env = await CoreWebView2Environment.CreateAsync(null,Path.Combine(Root,"WebView2"));
        if(window.IsDisposed)return;
        await view.EnsureCoreWebView2Async(env);
        var web = view.CoreWebView2;
        web.Settings.AreDefaultContextMenusEnabled = false;
        web.Settings.AreBrowserAcceleratorKeysEnabled = false;
        web.Settings.AreDevToolsEnabled = false;
        BindUpdates(window, web, url, updates, child);
        web.NewWindowRequested += (s,e) => { e.Handled=true; };
        var games = new GameWindows(runtime);
        bool scanning = false, again = false;
        web.WebMessageReceived += async (s,e) => {
            if (e.Source != url || e.WebMessageAsJson != "\"running-games\"") return;
            if (scanning) { again = true; return; }
            scanning = true;
            try {
                do {
                    again = false;
                    string ids = await Task.Run(() => games.Snapshot());
                    if (view.IsDisposed || window.IsDisposed) return;
                    if (!again && web.Source == url) web.PostWebMessageAsString("games:" + ids);
                } while (again);
            } catch (InvalidOperationException) { /* Closing the WebView during a scan. */ }
              catch (COMException) { /* The renderer disconnected. Manual selection still works. */ }
            finally { scanning = false; }
        };
        web.PermissionRequested += (s,e) => {
            if(e.PermissionKind==CoreWebView2PermissionKind.ClipboardRead && e.IsUserInitiated && e.Uri.StartsWith(url,StringComparison.Ordinal))
                e.State=CoreWebView2PermissionState.Allow;
        };
        web.Navigate(url);
    }
}

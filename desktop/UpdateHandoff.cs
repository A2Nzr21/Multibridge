using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

sealed partial class UpdateHandoff {
    // Lifetime is the process, not the form. File sharing also covers other
    // sessions and aliases of the same executable. Serialize registration with
    // the install transaction under the same per-path mutex.
    static FileStream instance;
    readonly string helper;
    public UpdateHandoff(string runtime) { helper = Path.Combine(runtime, "ApplyUpdate.exe"); }

    public static void Register() {
        using (var self = Process.GetCurrentProcess()) {
            string target = UpdateFiles.Image(self);
            // Never start a bridge unregistered. An inaccessible gate or a
            // timeout follows the launcher's existing CLI/GUI error path.
            using (var gate = UpdateFiles.Gate(target)) {
                try {
                    if (!gate.WaitOne(3000)) throw new IOException("MultiBridge is busy. Try again shortly.");
                } catch (AbandonedMutexException) { /* We now own the gate. */ }
                try { instance = File.OpenRead(target); }
                finally { gate.ReleaseMutex(); }
            }
        }
    }

    [DllImport("kernel32.dll")]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, [Out] byte[] buffer, int size, out int used);

    static bool JobEmpty(IntPtr job) {
        // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION.ActiveProcesses on x64.
        byte[] data = new byte[48];
        int used;
        var clock = Stopwatch.StartNew();
        do {
            if (!QueryInformationJobObject(job, 1, data, data.Length, out used) || used != data.Length) return false;
            if (BitConverter.ToUInt32(data, 40) == 0) return true;
            Thread.Sleep(25);
        } while (clock.ElapsedMilliseconds < 3000);
        return false;
    }

    public static ApprovedUpdate Shutdown(CloseReason reason, UpdateSession session, Process child,
                                           Task<bool> monitor, IntPtr job) {
        if (reason != CloseReason.UserClosing || child.HasExited || monitor.IsCompleted) return null;
        // Transfer once before requesting EOF: the reader disposes the session
        // on *any* EOF. Don't grant a helper anything until shutdown completes.
        var update = session.TakeApprovedOnExit();
        if (update == null) return null;
        try {
            if (!child.HasExited && !monitor.IsCompleted) {
                child.StandardInput.Close();
                if (child.WaitForExit(5000) && child.ExitCode == 0 && monitor.Wait(3000) && monitor.Result && JobEmpty(job))
                    return update;
            }
        } catch (Exception) { /* Service loss, failed read or incomplete shutdown. */ }
        update.Dispose();
        return null;
    }

    public bool Begin(ApprovedUpdate update) {
        try {
            using (var self = Process.GetCurrentProcess())
            using (var pins = new UpdateFiles()) {
                string target = UpdateFiles.Image(self);
                if (Path.GetFileName(target) != Release.AssetName) return false;
                pins.Pin(Path.GetDirectoryName(target), true);
                pins.Pin(Path.GetDirectoryName(helper), false);
                string identity = UpdateFiles.Identity(instance, target), hash = UpdateFiles.Hash(instance);
                using (var trusted = UpdateFiles.Read(helper, FileShare.Read)) {
                    if (UpdateFiles.Hash(trusted) != UpdatePackage.HelperHash || File.Exists(helper + ".config")) return false;
                    var info = new ProcessStartInfo(helper) {
                        WorkingDirectory = Path.GetDirectoryName(helper), UseShellExecute = false,
                        CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true
                    };
                    using (var process = Process.Start(info)) return Send(process, self, identity, hash, update);
                }
            }
        } catch (Exception) { return false; } // A failed handoff must never block normal exit.
    }

    static void Write(BinaryWriter writer, byte[] bytes) { writer.Write(bytes.Length); writer.Write(bytes); }

    static bool Send(Process process, Process self, string identity, string hash, ApprovedUpdate update) {
        var release = update.Release;
        var id = Guid.ParseExact(Path.GetFileName(Path.GetDirectoryName(update.Path)), "N");
        string stage = Path.Combine(UpdatePaths.Root, "Updates", id.ToString("N"));
        UpdateFiles.Require(update.Path == Path.Combine(stage, id.ToString("N") + ".partial") &&
            update.LeasePath == Path.Combine(stage, "MultiBridge-V2.owner"));
        using (var message = new MemoryStream())
        using (var writer = new BinaryWriter(message)) {
            writer.Write(self.Id);
            writer.Write(self.StartTime.ToFileTimeUtc());
            writer.Write(process.Id);
            Write(writer, Encoding.ASCII.GetBytes(identity));
            Write(writer, Encoding.ASCII.GetBytes(hash));
            writer.Write(id.ToByteArray());
            Write(writer, Encoding.ASCII.GetBytes(release.Tag));
            Write(writer, Encoding.ASCII.GetBytes(release.Sha256));
            writer.Write(release.Size);
            Write(writer, release.Body);
            Write(writer, release.Signature);
            writer.Flush();
            return Exchange(process, message.ToArray());
        }
    }

    static partial void BeforeCommit(ref bool send);

    static bool Exchange(Process process, byte[] message) {
        using (var input = process.StandardInput.BaseStream)
        using (var reply = process.StandardOutput.BaseStream) {
            // A maximum-size manifest can exceed the pipe buffer. Bound the
            // write as well as the reply, and never commit from the worker.
            var ack = Task.Run(() => {
                try {
                    input.Write(message, 0, message.Length);
                    input.Flush();
                    return reply.ReadByte() == 1;
                } catch (IOException) { return false; }
                  catch (ObjectDisposedException) { return false; }
            });
            if (!ack.Wait(10000) || !ack.Result || process.HasExited) return false;
            bool send = true;
            BeforeCommit(ref send);
            if (!send) return false;
            input.WriteByte(2);
            input.Flush();
            return true;
        }
    }
}

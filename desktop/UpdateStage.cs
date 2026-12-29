using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

// One directory per attempt: cancellation and a retry may overlap. The marker
// grants no consent. Its open handle prevents exclusive cleanup across processes.
sealed class UpdateStage : IDisposable {
    const string Marker = "MultiBridge-V2.owner";
    readonly string directory;
    readonly Pins pins = new Pins();
    FileStream lease;
    public string Payload { get { return PayloadPath(directory); } }
    public string LeasePath { get { return Path.Combine(directory, Marker); } }

    static string PayloadPath(string folder) {
        return Path.Combine(folder, Path.GetFileName(folder) + ".partial");
    }

    static byte[] Proof(string folder) {
        return Encoding.ASCII.GetBytes("MultiBridge V2 staging v1\n" + Path.GetFileName(PayloadPath(folder)) + "\n");
    }

    public UpdateStage(string updates) {
        directory = Path.Combine(updates, Guid.NewGuid().ToString("N"));
        try {
            pins.Hold(updates, true);
            pins.CreateAttempt(directory);
            lease = new FileStream(LeasePath, FileMode.CreateNew, FileAccess.Write, FileShare.Read);
            byte[] proof = Proof(directory);
            lease.Write(proof, 0, proof.Length);
            lease.Flush(); // Publish ownership before the feed creates any bytes.
        } catch {
            if (lease != null) lease.Dispose();
            pins.Dispose();
            throw;
        }
    }

    public void Dispose() {
        var owner = Interlocked.Exchange(ref lease, null);
        if (owner == null) return;
        BestEffort(() => {
            try { owner.Dispose(); }
            finally { pins.Dispose(); }
            using (var parents = new Pins()) {
                parents.Hold(Path.GetDirectoryName(directory), false);
                Reclaim(directory);
            }
        });
    }

    static void BestEffort(Action action) {
        try { action(); }
        catch (IOException) { /* Locked, gone or changed. Retry next launch. */ }
        catch (UnauthorizedAccessException) { }
        catch (System.Security.SecurityException) { }
        catch (ArgumentException) { }
        catch (NotSupportedException) { }
    }

    // Never run on the UI thread or under the session gate. Bound both the
    // number of entries and time between I/O calls, including unrelated entries.
    public static void Sweep(string updates) {
        BestEffort(() => {
            var clock = Stopwatch.StartNew();
            using (var parents = new Pins()) {
                parents.Hold(updates, false);
                int remaining = 64;
                foreach (string folder in Directory.EnumerateFileSystemEntries(updates)) {
                    if (remaining-- == 0 || clock.ElapsedMilliseconds >= 250) break;
                    string name = Path.GetFileName(folder);
                    Guid id;
                    if (Guid.TryParseExact(name, "N", out id) && id.ToString("N") == name)
                        BestEffort(() => Reclaim(folder));
                }
            }
        });
    }

    static void Reclaim(string folder) {
        string marker = Path.Combine(folder, Marker), payload = PayloadPath(folder);
        using (var dir = Open(folder, true, true)) {
            bool found = false, owned = false;
            foreach (string entry in Directory.EnumerateFileSystemEntries(folder)) {
                if (entry == marker && !owned) owned = true;
                else if (entry == payload && !found) found = true;
                else return; // Never guess, descend or partially clean mixed contents.
            }
            if (!owned) return;
            using (var handle = Open(marker, false, true))
            using (var record = new FileStream(handle, FileAccess.Read)) {
                byte[] expected = Proof(folder);
                if (record.Length != expected.Length) return;
                foreach (byte b in expected) if (record.ReadByte() != b) return;
                // Preserve the marker if opening or removing the payload fails.
                if (found) using (var file = Open(payload, false, true)) Remove(file);
                Remove(handle);
            }
            Remove(dir); // Windows refuses nonempty directories.
        }
    }

    // Pin each component before descending. Directory handles deny rename and
    // deletion; open the leaf itself without traversing reparse points. Delete
    // through the validated handle, never a second lookup of a checked path.
    sealed class Pins : IDisposable {
        readonly List<SafeFileHandle> held = new List<SafeFileHandle>();
        public void CreateAttempt(string path) {
            if (!CreateDirectory(path, IntPtr.Zero)) throw new IOException("Could not reserve update stage.");
            held.Add(Open(path, true, false));
        }
        public void Hold(string path, bool create) {
            string full = Path.GetFullPath(path), current = Path.GetPathRoot(full);
            foreach (string part in full.Substring(current.Length).Split(Path.DirectorySeparatorChar)) {
                current = Path.Combine(current, part);
                if (create && !Directory.Exists(current)) Directory.CreateDirectory(current);
                held.Add(Open(current, true, false));
            }
        }
        public void Dispose() { foreach (var handle in held) handle.Dispose(); }
    }

    const uint ListDirectory = 1, ReadAttributes = 0x80, GenericRead = 0x80000000, Delete = 0x10000;
    const uint OpenExisting = 3, OpenReparsePoint = 0x00200000, BackupSemantics = 0x02000000;
    const int FileDispositionInfo = 4;

    [StructLayout(LayoutKind.Sequential)]
    struct FileInfoNative {
        public FileAttributes Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool CreateDirectory(string path, IntPtr security);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateFile(string name, uint access, FileShare share, IntPtr security,
        uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll")]
    static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfoNative info);
    [DllImport("kernel32.dll")]
    static extern bool SetFileInformationByHandle(SafeFileHandle file, int kind, ref byte data, uint size);

    static SafeFileHandle Open(string path, bool directory, bool remove) {
        uint access = (directory ? ListDirectory | ReadAttributes : GenericRead) | (remove ? Delete : 0);
        var handle = CreateFile(path, access, directory ? FileShare.Read : FileShare.None, IntPtr.Zero,
            OpenExisting, OpenReparsePoint | BackupSemantics, IntPtr.Zero);
        FileInfoNative info;
        if (!handle.IsInvalid && GetFileInformationByHandle(handle, out info) &&
            (info.Attributes & FileAttributes.ReparsePoint) == 0 &&
            ((info.Attributes & FileAttributes.Directory) != 0) == directory && (directory || info.Links == 1))
            return handle;
        handle.Dispose();
        throw new IOException("Unavailable update staging entry.");
    }

    static void Remove(SafeFileHandle handle) {
        byte remove = 1;
        if (!SetFileInformationByHandle(handle, FileDispositionInfo, ref remove, 1))
            throw new IOException("Could not remove update staging entry.");
    }
}

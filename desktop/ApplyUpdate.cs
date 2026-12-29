using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

// Shared by the launcher and the standalone Framework helper. Hold directory
// components against rename, and check file identity on the opened handle.
sealed class UpdateFiles : IDisposable {
    readonly List<SafeFileHandle> directories = new List<SafeFileHandle>();
    const uint OpenReparsePoint = 0x00200000, BackupSemantics = 0x02000000;
    [StructLayout(LayoutKind.Sequential)]
    struct Info {
        public FileAttributes Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateFile(string path, uint access, FileShare share, IntPtr security,
        uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll")]
    static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Info info);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder name, int length, uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref int length);

    public static void Require(bool valid) {
        if (!valid) throw new InvalidDataException("Unavailable or changed update input.");
    }

    public static string Image(Process process) {
        var name = new StringBuilder(1024);
        int length = name.Capacity;
        Require(QueryFullProcessImageName(process.Handle, 0, name, ref length));
        return name.ToString();
    }

    public static string Hash(Stream file) {
        file.Position = 0;
        using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(file)).Replace("-", "");
    }

    static Info Inspect(SafeFileHandle handle, string path, bool directory) {
        Info info;
        var name = new StringBuilder(1024);
        Require(!handle.IsInvalid);
        Require(GetFileInformationByHandle(handle, out info));
        Require((info.Attributes & FileAttributes.ReparsePoint) == 0 &&
            ((info.Attributes & FileAttributes.Directory) != 0) == directory && (directory || info.Links == 1));
        uint length = GetFinalPathNameByHandle(handle, name, name.Capacity, 0);
        Require(length > 0 && length < name.Capacity &&
            String.Equals(name.ToString(), @"\\?\" + path, StringComparison.OrdinalIgnoreCase));
        return info;
    }

    public void Pin(string folder, bool writable) {
        string current = Path.GetPathRoot(folder);
        Require(current.Length == 3 && folder == Path.GetFullPath(folder));
        foreach (string part in folder.Substring(current.Length).Split('\\')) {
            current = Path.Combine(current, part);
            // Transactional renames need directory write access. Keep
            // delete/rename denied there, and deny writes on every ancestor.
            var share = writable && current == folder ? FileShare.ReadWrite : FileShare.Read;
            var handle = CreateFile(current, 0x81, share, IntPtr.Zero, 3,
                OpenReparsePoint | BackupSemantics, IntPtr.Zero);
            directories.Add(handle);
            var info = Inspect(handle, current, true);
            if (writable && current == folder) Require((info.Attributes & FileAttributes.ReadOnly) == 0);
        }
    }

    public static FileStream Read(string path, FileShare share) {
        var handle = CreateFile(path, 0x80000000, share, IntPtr.Zero, 3, OpenReparsePoint, IntPtr.Zero);
        try {
            Inspect(handle, path, false);
            return new FileStream(handle, FileAccess.Read);
        } catch { handle.Dispose(); throw; }
    }

    public static string Identity(FileStream file, string path) {
        var info = Inspect(file.SafeFileHandle, path, false);
        Require((info.Attributes & FileAttributes.ReadOnly) == 0);
        return Id(info);
    }

    static string Id(Info info) { return String.Format("{0:X8}{1:X8}{2:X8}", info.Volume, info.IndexHigh, info.IndexLow); }

    public static Mutex Gate(string path) {
        using (var input = new MemoryStream(Encoding.UTF8.GetBytes(path.ToUpperInvariant())))
            return new Mutex(false, @"Global\MultiBridge-V2-" + Hash(input));
    }

    public void Dispose() { foreach (var handle in directories) handle.Dispose(); }
}

static partial class ApplyUpdate {
    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(IntPtr process, int kind, [Out] IntPtr[] data, int size, out int used);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll")] static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);

    static Process Parent() {
        // PROCESS_BASIC_INFORMATION.InheritedFromUniqueProcessId, native x64.
        var data = new IntPtr[6];
        int used;
        UpdateFiles.Require(NtQueryInformationProcess(new IntPtr(-1), 0, data, 48, out used) == 0 && used == 48);
        int id = data[5].ToInt32();
        foreach (int stream in new[] { -10, -11 }) {
            uint server;
            UpdateFiles.Require(GetNamedPipeServerProcessId(GetStdHandle(stream), out server) && server == id);
        }
        return Process.GetProcessById(id);
    }

    static byte[] Bytes(BinaryReader input, int max) {
        int length = input.ReadInt32();
        UpdateFiles.Require(length > 0 && length <= max);
        var bytes = input.ReadBytes(length);
        UpdateFiles.Require(bytes.Length == length);
        return bytes;
    }

    static string Text(BinaryReader input, int max) { return Encoding.ASCII.GetString(Bytes(input, max)); }

    static int Apply(Process parent, BinaryReader input, Stream output, CancellationTokenSource deadline) {
        string target = UpdateFiles.Image(parent);
        var installed = typeof(ApplyUpdate).Assembly.GetName().Version;
        UpdateFiles.Require(Path.GetFileName(target) == Release.AssetName &&
            input.ReadInt32() == parent.Id && input.ReadInt64() == parent.StartTime.ToFileTimeUtc() &&
            input.ReadInt32() == Process.GetCurrentProcess().Id);
        string identity = Text(input, 24), originalHash = Text(input, 64);
        string guid = new Guid(input.ReadBytes(16)).ToString("N");
        string folder = Path.Combine(UpdatePaths.Root, "Updates", guid);
        string tag = Text(input, 20), digest = Text(input, 64);
        int size = input.ReadInt32();
        Release release;
        using (var key = UpdateKey.Open()) {
            release = Release.Verify(Bytes(input, Release.MaxManifest), Bytes(input, key.KeySize / 8), tag, installed, key);
            UpdateFiles.Require(release.Sha256 == digest && release.Size == size);
        }
        using (var pins = new UpdateFiles()) {
            pins.Pin(Path.GetDirectoryName(target), true);
            pins.Pin(folder, false);
            using (var lease = UpdateFiles.Read(Path.Combine(folder, "MultiBridge-V2.owner"), FileShare.ReadWrite))
            using (var payload = UpdateFiles.Read(Path.Combine(folder, guid + ".partial"), FileShare.Read)) {
                var proof = Encoding.ASCII.GetBytes("MultiBridge V2 staging v1\n" + guid + ".partial\n");
                UpdateFiles.Require(lease.Length == proof.Length && new BinaryReader(lease).ReadBytes(proof.Length).SequenceEqual(proof));
                using (var original = UpdateFiles.Read(target, FileShare.Read)) {
                    CheckOriginal(original, target, identity, originalHash);
                    var version = FileVersionInfo.GetVersionInfo(target);
                    UpdateFiles.Require(version.ProductName == "MultiBridge V2" && version.FileVersion == installed.ToString());
                    release.VerifyAsset(payload);
                    // ACK only after taking the lease. A timeout or broken channel
                    // cannot authorize a later install: a final commit is mandatory.
                    output.WriteByte(1);
                    output.Flush();
                    UpdateFiles.Require(input.ReadByte() == 2);
                    deadline.CancelAfter(Timeout.Infinite);
                    UpdateFiles.Require(parent.WaitForExit(10000) && parent.ExitCode == 0);
                }
                return Replace(target, identity, originalHash, payload, release);
            }
        }
    }

    internal static void CheckOriginal(FileStream file, string path, string identity, string hash) {
        UpdateFiles.Require(UpdateFiles.Identity(file, path) == identity && UpdateFiles.Hash(file) == hash);
    }

    // KTM handles are closed by CloseHandle. No ordinary filesystem writes
    // are attempted if the volume or Windows build lacks transactional NTFS.
    [DllImport("KtmW32.dll")]
    static extern SafeFileHandle CreateTransaction(IntPtr security, IntPtr id, uint options,
        uint isolation, uint flags, uint timeout, IntPtr description);
    [DllImport("KtmW32.dll")] static extern bool CommitTransaction(SafeFileHandle tx);
    [DllImport("KtmW32.dll")] static extern bool RollbackTransaction(SafeFileHandle tx);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateFileTransacted(string path, uint access, FileShare share,
        IntPtr security, uint creation, uint flags, IntPtr template, SafeFileHandle tx, IntPtr mini, IntPtr extended);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool MoveFileTransacted(string from, string to, IntPtr progress, IntPtr data,
        uint flags, SafeFileHandle tx);
    [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    static extern bool GetVolumeInformationByHandleW(SafeFileHandle file, IntPtr label, uint capacity,
        IntPtr serial, IntPtr component, out uint flags, StringBuilder system, uint length);

    static partial void VolumeCapabilities(string target, ref uint flags);

    static void RequireTransactions(FileStream file, string target) {
        var system = new StringBuilder(32);
        uint flags;
        UpdateFiles.Require(GetVolumeInformationByHandleW(file.SafeFileHandle, IntPtr.Zero, 0,
            IntPtr.Zero, IntPtr.Zero, out flags, system, (uint)system.Capacity));
        VolumeCapabilities(target, ref flags);
        UpdateFiles.Require(system.ToString() == "NTFS" && (flags & 0x00200000) != 0); // FILE_SUPPORTS_TRANSACTIONS
    }

    static FileStream OpenInTransaction(SafeFileHandle tx, string path, bool create) {
        // Take writer isolation even for reads. CREATE_NEW or OPEN_EXISTING,
        // FILE_FLAG_OPEN_REPARSE_POINT, no sharing and no truncation.
        var handle = CreateFileTransacted(path, 0xC0000000, FileShare.None, IntPtr.Zero,
            create ? 1u : 3u, 0x00200000, IntPtr.Zero, tx, IntPtr.Zero, IntPtr.Zero);
        try {
            UpdateFiles.Require(!handle.IsInvalid);
            return new FileStream(handle, FileAccess.ReadWrite);
        } catch { handle.Dispose(); throw; }
    }

    static void Move(SafeFileHandle tx, string from, string to) {
        // Neither COPY_ALLOWED nor REPLACE_EXISTING: both destinations must be free.
        UpdateFiles.Require(MoveFileTransacted(from, to, IntPtr.Zero, IntPtr.Zero, 0, tx));
    }

    static partial void Boundary(string phase, SafeFileHandle tx, string target, string temp, string backup);

    static int Replace(string target, string identity, string hash, FileStream payload, Release release) {
        using (var gate = UpdateFiles.Gate(target)) {
            UpdateFiles.Require(gate.WaitOne(0));
            try {
                using (var file = UpdateFiles.Read(target, FileShare.None)) {
                    CheckOriginal(file, target, identity, hash);
                    RequireTransactions(file, target);
                }
                return Install(target, identity, hash, payload, release);
            } finally { gate.ReleaseMutex(); }
        }
    }

    static int Install(string target, string identity, string hash, FileStream payload, Release release) {
        string prefix = target + "." + Guid.NewGuid().ToString("N");
        string temp = prefix + ".tmp", backup = prefix + ".bak";
        Boundary("start", null, target, temp, backup);
        using (var tx = CreateTransaction(IntPtr.Zero, IntPtr.Zero, 0, 0, 0, 30000, IntPtr.Zero)) {
            UpdateFiles.Require(!tx.IsInvalid);
            bool committed = false;
            try {
                string approved;
                using (var copy = OpenInTransaction(tx, temp, true)) {
                    approved = UpdateFiles.Identity(copy, temp);
                    payload.Position = 0;
                    payload.CopyTo(copy);
                    copy.Flush(true);
                    release.VerifyAsset(copy);
                }
                using (var file = OpenInTransaction(tx, target, false)) CheckOriginal(file, target, identity, hash);
                Boundary("prepared", tx, target, temp, backup);
                Move(tx, target, backup);
                Boundary("moved", tx, target, temp, backup);
                Move(tx, temp, target);
                Boundary("paired", tx, target, temp, backup);
                // Verify both destinations in the private view and keep both
                // exclusive handles open across synchronous commit.
                using (var old = OpenInTransaction(tx, backup, false))
                using (var next = OpenInTransaction(tx, target, false)) {
                    CheckOriginal(old, backup, identity, hash);
                    CheckApproved(next, target, approved, release);
                    // The new file inherits directory permissions. Require the
                    // same owner, primary group and discretionary ACL.
                    const AccessControlSections policy = AccessControlSections.Owner |
                        AccessControlSections.Group | AccessControlSections.Access;
                    UpdateFiles.Require(old.GetAccessControl().GetSecurityDescriptorSddlForm(policy) ==
                        next.GetAccessControl().GetSecurityDescriptorSddlForm(policy));
                    Boundary("verified", tx, target, temp, backup);
                    committed = CommitTransaction(tx);
                    UpdateFiles.Require(committed);
                }
                Boundary("committed", tx, target, temp, backup);
                using (var old = UpdateFiles.Read(backup, FileShare.Read))
                using (var next = UpdateFiles.Read(target, FileShare.Read)) {
                    CheckOriginal(old, backup, identity, hash);
                    CheckApproved(next, target, approved, release);
                }
                Boundary("checked", tx, target, temp, backup);
                return 0;
            } catch (Exception) {
                // A committed pair must never be undone with unprotected moves.
                if (committed) return 3;
                try {
                    Boundary("rollback", tx, target, temp, backup);
                    if (!RollbackTransaction(tx)) return 2;
                    using (var old = UpdateFiles.Read(target, FileShare.Read)) CheckOriginal(old, target, identity, hash);
                    return 1;
                } catch (Exception) { return 2; } // Abort or original cannot be confirmed.
            }
        }
    }

    static void CheckApproved(FileStream next, string target, string approved, Release release) {
        UpdateFiles.Require(UpdateFiles.Identity(next, target) == approved);
        release.VerifyAsset(next);
    }

    public static int Main(string[] args) {
        if (args.Length != 0) return 1;
        try {
            using (var parent = Parent())
            using (var input = new BinaryReader(Console.OpenStandardInput()))
            using (var output = Console.OpenStandardOutput())
            using (var deadline = new CancellationTokenSource(15000))
            using (deadline.Token.Register(() => Environment.Exit(1))) {
                return Apply(parent, input, output, deadline);
            }
        } catch (Exception) { return 1; }
    }
}

$ErrorActionPreference = 'Stop'
$src = Join-Path (Split-Path $PSScriptRoot) 'desktop'
$work = [IO.Directory]::CreateDirectory((Join-Path ([IO.Path]::GetTempPath()) ('mb-exit-' + [guid]::NewGuid().ToString('N')))).FullName
$csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$signer = [Security.Cryptography.RSACng]::new(2048)
function Compile($name, $main, $sources) {
    & $csc /nologo /warnaserror+ /platform:x64 /target:winexe /r:System.Net.Http.dll /r:System.Windows.Forms.dll "/main:$main" "/out:$work\$name.exe" @sources
    if ($LASTEXITCODE) { throw "Failed to compile $name" }
}
function Hidden($image, $mode) {
    $info = [Diagnostics.ProcessStartInfo]::new($image, $mode)
    $info.UseShellExecute = $false
    $info.WorkingDirectory = $work
    $info.CreateNoWindow = $true
    $info.EnvironmentVariables['MB_FIXTURE_RESULT'] = Join-Path $work "result-$mode"
    $info.RedirectStandardInput = $info.RedirectStandardOutput = $info.RedirectStandardError = $true
    [Diagnostics.Process]::Start($info)
}
function Finish($p, $expected = 0) {
    try {
        if (!$p.WaitForExit(20000)) { throw 'Fixture timeout' }
        if ($p.ExitCode -ne $expected) { throw "Exit $($p.ExitCode): $($p.StandardError.ReadToEnd())" }
    } finally { $p.Dispose() }
}
function Assert($ok, $why) { if (!$ok) { throw $why } }
try {
    $modulus = [Convert]::ToBase64String($signer.ExportParameters($false).Modulus)
    @"
using System;
using System.Security.Cryptography;
[assembly: System.Reflection.AssemblyVersion("2.0.0.0")]
[assembly: System.Reflection.AssemblyProduct("MultiBridge V2")]
[assembly: System.Reflection.AssemblyInformationalVersion("2.0.0")]
static class UpdateKey {
    public static RSA Open() {
        var key = new RSACng();
        key.ImportParameters(new RSAParameters { Modulus = Convert.FromBase64String("$modulus"), Exponent = new byte[] {1,0,1} });
        return key;
    }
}
static class UpdatePaths { public static readonly string Root = @"$work"; }
"@ | Set-Content "$work\Fixture.cs" -Encoding UTF8
    @'
using System;
using System.Diagnostics;
using System.IO;
using Microsoft.Win32.SafeHandles;
// Compiled into this fixture only. All mutations use the disposable helper's
// own transaction or a normal competing open in the sandbox.
static partial class ApplyUpdate {
    static void WriteByte(SafeFileHandle tx, string path, bool create) {
        using (var file = OpenInTransaction(tx, path, create)) { file.WriteByte(0); file.Flush(true); }
    }
    static void Mark(string phase) { File.AppendAllText(Path.Combine(UpdatePaths.Root, "steps"), phase + "\n"); }
    static partial void VolumeCapabilities(string target, ref uint flags) {
        if (new DirectoryInfo(Path.GetDirectoryName(target)).Name == "unsupported") {
            flags = 0;
            Mark("unsupported");
        }
    }
    static partial void Boundary(string phase, SafeFileHandle tx, string target, string temp, string backup) {
        string mode = new DirectoryInfo(Path.GetDirectoryName(target)).Name;
        Mark(phase);
        if (phase == "start") {
            if (mode == "backupoccupied") File.WriteAllText(backup, "foreign");
            if (mode == "registration") {
                var info = new ProcessStartInfo(target, "contender") { UseShellExecute = false, CreateNoWindow = true };
                using (var peer = Process.Start(info)) {
                    if (!peer.WaitForExit(6000) || peer.ExitCode != 0) throw new Exception("uncoordinated peer");
                    Mark("peer refused");
                }
            }
        }
        if (phase == "prepared") {
            if (mode == "before") throw new IOException();
            if (mode == "original") WriteByte(tx, target, false);
            if (mode == "sibling") WriteByte(tx, temp, false);
            if (mode == "foreignid" || mode == "siblingid") {
                string path = mode == "foreignid" ? target : temp;
                Move(tx, path, target + ".other");
                using (var file = OpenInTransaction(tx, path, true))
                using (var input = File.OpenRead(Path.Combine(UpdatePaths.Root, mode == "foreignid" ? "Dummy.exe" : "next.exe"))) input.CopyTo(file);
            }
        }
        if (phase == "moved") {
            if (mode == "afterfirst" || mode == "abortfail") throw new IOException();
            if (mode == "occupied") WriteByte(tx, target, true);
        }
        if (phase == "paired" && mode == "badbackup") WriteByte(tx, backup, false);
        if (phase == "verified") {
            foreach (string path in new[] { target, temp, backup }) {
                try {
                    using (File.Open(path, FileMode.OpenOrCreate, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete)) { }
                    throw new Exception("outside write allowed");
                } catch (IOException ex) {
                    int code = ex.HResult & 0xffff;
                    if (code != 6800 && code != 32) throw; // transactional conflict or sharing violation
                }
            }
            Mark("three outside writes blocked");
            if (mode == "beforecommit") throw new IOException();
        }
        if (phase == "rollback" && mode == "abortfail") throw new IOException();
        if (phase == "committed" && mode == "postfail") throw new IOException();
        if (phase == "committed" && mode == "postdigest") {
            using (var file = File.OpenWrite(target)) file.WriteByte(0);
            Mark("changed installed bytes");
        }
        if (phase == "committed" && mode == "postidentity") {
            File.Move(backup, backup + ".saved");
            File.Copy(backup + ".saved", backup);
            Mark("changed backup identity");
        }
    }
}
static class Probe {
    static int Main(string[] args) {
        int status = ApplyUpdate.Main(args);
        var path = Environment.GetEnvironmentVariable("MB_FIXTURE_RESULT");
        // Publish in one create: the parent may still hold a directory pin during refusal.
        using (File.Open(path + "." + status, FileMode.CreateNew)) { }
        return status;
    }
}
'@ | Set-Content "$work\Probe.cs"
    $common = "$src\Release.cs", "$src\ApplyUpdate.cs", "$work\Fixture.cs"
    Compile 'ApplyUpdate' 'Probe' ($common + @("$work\Probe.cs"))
    $helper = "$work\ApplyUpdate.exe"
    $pin = (Get-FileHash $helper).Hash
    "static class UpdatePackage { public const string HelperHash = `"$pin`"; }" | Set-Content "$work\Package.cs"
    @'
using System;
using System.IO;
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Runtime.InteropServices;
sealed partial class UpdateHandoff {
    static partial void BeforeCommit(ref bool send) {
        if (Environment.GetCommandLineArgs()[1] == "drop") {
            File.WriteAllText(Path.Combine(UpdatePaths.Root, "acknowledged"), "yes");
            send = false;
        }
    }
}
class Dummy : IReleaseFeed {
    sealed class BrokenMonitor : TextReader {
        readonly TextReader reader;
        public BrokenMonitor(TextReader reader) { this.reader = reader; }
        public override async Task<string> ReadLineAsync() {
            await reader.ReadLineAsync();
            throw new IOException("fixture monitor failure after stdin close");
        }
    }
    [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr a, string name);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    static string mode;
    static string At(string file) { return Path.Combine(UpdatePaths.Root, file); }
    static void ChangedTarget() {
        string target = At("changed.exe");
        File.Copy(At("Dummy.exe"), target);
        string identity, hash;
        using (var original = UpdateFiles.Read(target, FileShare.None)) {
            identity = UpdateFiles.Identity(original, target);
            hash = UpdateFiles.Hash(original);
        }
        File.AppendAllText(target, "changed");
        using (var file = UpdateFiles.Read(target, FileShare.None)) {
            string before = UpdateFiles.Hash(file);
            try { ApplyUpdate.CheckOriginal(file, target, identity, hash); throw new Exception("changed bytes"); }
            catch (InvalidDataException) { if (UpdateFiles.Hash(file) != before) throw; }
        }
        File.Move(target, At("saved.exe"));
        File.Copy(At("Dummy.exe"), target);
        using (var file = UpdateFiles.Read(target, FileShare.None)) {
            try { ApplyUpdate.CheckOriginal(file, target, identity, hash); throw new Exception("changed identity"); }
            catch (InvalidDataException) { if (UpdateFiles.Hash(file) != hash) throw; }
        }
        using (var pins = new UpdateFiles()) {
            try { pins.Pin(At("junction"), true); throw new Exception("accepted reparse point"); }
            catch (InvalidDataException) { }
        }
    }
    public Task<Release> CheckAsync(CancellationToken token) {
        using (var key = UpdateKey.Open()) return Task.FromResult(Release.Verify(File.ReadAllBytes(At("body")),
            File.ReadAllBytes(At("proof")), "v2.0.1", new Version(2,0,0), key));
    }
    public Task<string> DownloadAsync(Release release, string path, IProgress<int> progress, CancellationToken token) {
        File.Copy(At("next.exe"), path);
        if (mode == "tamper") File.AppendAllText(path, "!");
        return Task.FromResult(path);
    }
    static int Run() {
        if (mode == "service" || mode == "fail") { Console.ReadLine(); return mode == "fail" ? 3 : 0; }
        if (mode == "changed") { ChangedTarget(); return 0; }
        if (mode == "contender") {
            var timer = Stopwatch.StartNew();
            try { UpdateHandoff.Register(); return 98; }
            catch (IOException ex) {
                if (timer.ElapsedMilliseconds < 2900 || ex.Message != "MultiBridge is busy. Try again shortly.") throw;
                return 0;
            }
        }
        UpdateHandoff.Register();
        if (mode == "peer") { Console.WriteLine("ready"); Console.ReadLine(); return 0; }
        using (var session = new UpdateSession(new Dummy(), UpdatePaths.Root, "panel")) {
            session.StartupCleanup.Wait();
            session.SetIdle(true); session.Handle("ready"); session.Publish(_ => {}); session.Handle("update");
            string state = null;
            session.Publish(value => state = value);
            if (state != "update:staged:2.0.1:100") throw new Exception("stage: " + state);
            if (mode == "cancel") session.Handle("cancel");
            if (mode == "renderer") session.Dispose();
            if (mode == "eof") session.MonitorAsync(new StringReader("")).Wait();
            var job = CreateJobObject(IntPtr.Zero, null);
            Process bridge = null;
            try {
                var start = new ProcessStartInfo(At("Dummy.exe"), mode == "child" ? "fail" : "service") {
                    CreateNoWindow = true, UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true
                };
                using (var child = Process.Start(start)) {
                    if (!AssignProcessToJobObject(job, child.Handle)) throw new Exception("fixture job");
                    if (mode == "busy") {
                        bridge = Process.Start(start);
                        if (!AssignProcessToJobObject(job, bridge.Handle)) throw new Exception("fixture member");
                    }
                    var monitor = session.MonitorAsync(mode == "readfail" ? (TextReader)new BrokenMonitor(child.StandardOutput) : child.StandardOutput);
                    var reason = mode == "shutdown" ? CloseReason.WindowsShutDown : CloseReason.UserClosing;
                    using (var approval = UpdateHandoff.Shutdown(reason, session, child, monitor, job)) {
                        if (!child.HasExited) { child.StandardInput.Close(); child.WaitForExit(3000); }
                        if (approval == null) { Console.WriteLine("declined"); return 0; }
                        var path = approval.Path;
                        if (mode == "signature") {
                            var field = typeof(Release).GetField("signature", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance);
                            ((byte[])field.GetValue(approval.Release))[0] ^= 1;
                        }
                        if (mode == "digest") typeof(Release).GetProperty("Sha256").SetValue(approval.Release, new string('0',64));
                        if (mode == "lockedstage") {
                            using (File.OpenRead(path)) {
                                approval.Dispose(); UpdateStage.Sweep(At("Updates"));
                                if (!File.Exists(path) || !File.Exists(approval.LeasePath)) throw new Exception("lost ownership");
                            }
                            UpdateStage.Sweep(At("Updates"));
                            if (File.Exists(path)) throw new Exception("stale staging");
                            Console.WriteLine("refused"); return 0;
                        }
                        bool sent = new UpdateHandoff(UpdatePaths.Root).Begin(approval);
                        approval.Dispose();
                        if (!sent) { Console.WriteLine("refused"); return 0; }
                        UpdateStage.Sweep(At("Updates"));
                        if (!File.Exists(path)) throw new Exception("lost lease during parent wait");
                        Console.WriteLine("ack");
                        if (mode == "timeout") Thread.Sleep(12000);
                        return mode == "crash" ? 17 : 0;
                    }
                }
            } finally {
                if (bridge != null) using (bridge) { bridge.StandardInput.Close(); bridge.WaitForExit(3000); }
                CloseHandle(job);
            }
        }
    }
    static int Main(string[] args) {
        try { mode = args[0]; return Run(); }
        catch (Exception ex) { Console.Error.WriteLine(ex); return 99; }
    }
}
'@ | Set-Content "$work\Dummy.cs"
    Compile 'Dummy' 'Dummy' ($common + @("$work\Dummy.cs", "$work\Package.cs", "$src\UpdateHandoff.cs", "$src\UpdateSession.cs", "$src\UpdateStage.cs", "$src\ReleaseFeed.cs"))
    '[assembly:System.Reflection.AssemblyVersion("2.0.1.0")] class Next { static void Main() {} }' | Set-Content "$work\Next.cs"
    Compile 'next' 'Next' @("$work\Next.cs")
    $new = (Get-FileHash "$work\next.exe").Hash
    $old = (Get-FileHash "$work\Dummy.exe").Hash
    $body = [Text.Encoding]::UTF8.GetBytes((([ordered]@{version='2.0.1';platform='win-x64';name='MultiBridge-V2.exe';size=(Get-Item "$work\next.exe").Length;sha256=$new}) | ConvertTo-Json -Compress))
    [IO.File]::WriteAllBytes("$work\body", $body)
    [IO.File]::WriteAllBytes("$work\proof", $signer.SignData($body, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1))
    Finish (Hidden $helper 'untrusted.exe') 1
    Finish (Hidden $helper '') 1
    Write-Output 'PASS: rejects command arguments and unrelated parent'
    [void][IO.Directory]::CreateDirectory("$work\real")
    [void](New-Item -ItemType Junction -Path "$work\junction" -Target "$work\real")
    try { Finish (Hidden "$work\Dummy.exe" 'changed') } finally { [IO.Directory]::Delete("$work\junction") }
    Write-Output 'PASS: changed bytes, changed file ID, junction'
    $image = "$work\Dummy.exe"
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $key = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($image.ToUpperInvariant()))).Replace('-','') } finally { $sha.Dispose() }
    $gate = [Threading.Mutex]::new($true, "Global\MultiBridge-V2-$key")
    try { Finish (Hidden $image 'contender') } finally { $gate.ReleaseMutex(); $gate.Dispose() }
    Write-Output 'PASS: registration timeout refuses uncoordinated start'
    $faults = @('unsupported','before','original','foreignid','sibling','siblingid','backupoccupied','occupied','afterfirst','abortfail','badbackup','beforecommit','postfail','postdigest','postidentity','registration')
    foreach ($mode in (@('fileReadonly','denied','customAcl') + $faults + @('drop','readfail','cancel','renderer','shutdown','eof','child','busy','cli','lock','readonly','lockedstage','tamper','signature','digest','crash','timeout','renamed','helper','success'))) {
        $dir = [IO.Directory]::CreateDirectory("$work\$mode")
        $target = Join-Path $dir.FullName 'MultiBridge-V2.exe'
        if ($mode -eq 'renamed') { $target = Join-Path $dir.FullName 'Other.exe' }
        Copy-Item "$work\Dummy.exe" $target
        $hold = $other = $null
        $result = Join-Path $work "result-$mode.*"
        if (Test-Path "$work\steps") { Remove-Item "$work\steps" }
        try {
            if ($mode -eq 'cli') {
                $other = Hidden $target 'peer'
                Assert ($other.StandardOutput.ReadLineAsync().Result -eq 'ready') 'second instance'
            }
            if ($mode -eq 'lock') { $hold = [IO.File]::OpenRead($target) }
            if ($mode -eq 'readonly') { $dir.Attributes = $dir.Attributes -bor [IO.FileAttributes]::ReadOnly }
            if ($mode -eq 'fileReadonly') { (Get-Item $target).IsReadOnly = $true }
            if ($mode -eq 'denied') {
                $access = [Security.AccessControl.AccessControlSections]::Access
                $saved = $dir.GetAccessControl().GetSecurityDescriptorSddlForm($access)
                $acl = $dir.GetAccessControl()
                $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.WindowsIdentity]::GetCurrent().User, 'CreateFiles', 'Deny'))
                $dir.SetAccessControl($acl)
                try { [IO.File]::Create((Join-Path $dir.FullName 'probe')).Dispose(); throw 'Fixture still writable' }
                catch [UnauthorizedAccessException] { }
            }
            if ($mode -eq 'customAcl') {
                $acl = [IO.File]::GetAccessControl($target)
                $acl.SetAccessRuleProtection($true, $true)
                [IO.File]::SetAccessControl($target, $acl)
            }
            if ($mode -eq 'helper') { [IO.File]::AppendAllText($helper, '!') }
            $p = Hidden $target $mode
            $reply = $p.StandardOutput.ReadLineAsync()
            Finish $p $(if ($mode -eq 'crash') { 17 } else { 0 })
            if ($mode -in 'cancel','renderer','shutdown','eof','child','busy','readfail') { Assert ($reply.Result -eq 'declined') "${mode}: unexpected handoff" }
            elseif ($mode -in 'renamed','helper','readonly','fileReadonly','lockedstage') { Assert ($reply.Result -eq 'refused') "${mode}: unexpected acknowledgement" }
            else {
                $expected = if ($mode -in 'drop','signature','digest','tamper') { 'refused' } else { 'ack' }
                Assert ($reply.Result -eq $expected) "unexpected handoff: $mode"
                if ($mode -eq 'drop') { Assert (Test-Path "$work\acknowledged") 'missing ACK before drop' }
                $watch = [Diagnostics.Stopwatch]::StartNew()
                while (!(Test-Path $result) -and $watch.ElapsedMilliseconds -lt 15000) { Start-Sleep -Milliseconds 30 }
                Assert (Test-Path $result) "helper timeout: $mode"
                $status = (Get-Item $result).Extension.TrimStart('.')
                $steps = if (Test-Path "$work\steps") { @(Get-Content "$work\steps") -join ',' } else { '' }
                $wanted = if ($mode -in 'success','registration') { '0' } elseif ($mode -eq 'abortfail') { '2' } elseif ($mode -like 'post*') { '3' } else { '1' }
                Assert ($status -eq $wanted) "helper result: $mode ($status) $steps"
                if ($mode -eq 'registration') { Assert ($steps -match 'peer refused') 'peer did not wait for gate' }
                if ($mode -eq 'drop') { Assert (!$steps) 'transaction after dropped commit' }
                if ($mode -eq 'unsupported') { Assert ($steps -eq 'unsupported') 'fallback on unsupported volume' }
                if ($mode -in 'before','backupoccupied') { Assert ($steps -match 'prepared,rollback$') "first move: $steps" }
                if ($mode -in 'occupied','afterfirst','abortfail') { Assert ($steps -match 'moved,rollback$') "second move: $steps" }
                if ($mode -in 'original','foreignid','sibling','siblingid','badbackup') { Assert ($steps -match 'paired,rollback$') "validation: $steps" }
                if ($mode -eq 'beforecommit') { Assert ($steps -match 'three outside writes blocked,rollback$') "commit refusal: $steps" }
                if ($mode -eq 'postdigest') { Assert ($steps -match 'committed,changed installed bytes$') "installed digest: $steps" }
                if ($mode -eq 'postidentity') { Assert ($steps -match 'committed,changed backup identity$') "backup identity: $steps" }
                if ($mode -in 'success','registration') { Assert ($steps -match 'three outside writes blocked,committed,checked$') "postconditions: $steps" }
            }
            Assert (@(Get-ChildItem $dir.FullName -Force -Filter '*.tmp').Count -eq 0) "owned copy survived: $mode"
            $backups = @(Get-ChildItem $dir.FullName -Filter '*.bak')
            if ($mode -eq 'customAcl') {
                Assert ([IO.File]::GetAccessControl($target).AreAccessRulesProtected) 'lost protected permissions on original'
                Assert ($steps -match 'paired,rollback$') "permissions: $steps"
            }
            if ($mode -in 'success','registration' -or $mode -like 'post*') {
                Assert ($backups.Count -eq 1 -and (Get-FileHash $backups[0].FullName).Hash -eq $old) 'oldHash == backupHash'
                if ($mode -eq 'success') { Finish (Hidden $target 'run') }
                Assert ($backups[0].Name -cmatch '^MultiBridge-V2\.exe\.[0-9a-f]{32}\.bak$') 'backup name'
                if ($mode -eq 'postdigest') {
                    $expectedBytes = [IO.File]::ReadAllBytes("$work\next.exe")
                    $expectedBytes[0] = 0
                    Assert ([Linq.Enumerable]::SequenceEqual([IO.File]::ReadAllBytes($target), $expectedBytes)) 'changed target overwritten'
                } else { Assert ((Get-FileHash $target).Hash -eq $new) 'approvedHash == currentHash' }
                if ($mode -eq 'postidentity') { Assert ((Get-FileHash ($backups[0].FullName + '.saved')).Hash -eq $old) 'lost moved original' }
                [IO.File]::Replace($backups[0].FullName, $target, (Join-Path $dir.FullName 'replaced.exe'))
            } elseif ($mode -eq 'backupoccupied') {
                Assert ($backups.Count -eq 1 -and [IO.File]::ReadAllText($backups[0].FullName) -eq 'foreign') 'overwrote foreign backup'
            } else { Assert ($backups.Count -eq 0) "unexpected backup: $mode" }
            Assert (!(Test-Path "$target.other")) 'transaction artifact survived'
            Assert ((Get-FileHash $target).Hash -eq $old) "oldHash == currentHash: $mode"
            Write-Output "PASS: $mode"
        } finally {
            if ($other) { $other.StandardInput.Close(); Finish $other }
            if ($hold) { $hold.Dispose() }
            if ($mode -eq 'readonly') { $dir.Attributes = [IO.FileAttributes]::Directory }
            if ($mode -eq 'fileReadonly') { (Get-Item $target).IsReadOnly = $false }
            if ($mode -eq 'denied') {
                $restore = $dir.GetAccessControl()
                $restore.SetSecurityDescriptorSddlForm($saved, $access)
                $dir.SetAccessControl($restore)
                # Windows can mark a restored DACL as auto-inherited (AI).
                $actual = $dir.GetAccessControl().GetSecurityDescriptorSddlForm($access)
                Assert (($actual -creplace '^D:AI','D:') -ceq ($saved -creplace '^D:AI','D:')) 'fixture permissions not restored'
                [IO.File]::Create((Join-Path $dir.FullName 'restored.probe')).Dispose()
            }
            if ($mode -eq 'helper') {
                $s = [IO.File]::OpenWrite($helper)
                try { $s.SetLength($s.Length - 1) } finally { $s.Dispose() }
            }
        }
    }
} finally {
    $signer.Dispose()
    Remove-Item -LiteralPath $work -Recurse -Force
}

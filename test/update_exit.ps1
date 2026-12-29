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
using System.IO;
static class Probe {
    static int Main(string[] args) {
        int status = ApplyUpdate.Main(args);
        var path = Path.Combine(UpdatePaths.Root, "result");
        File.WriteAllText(path + ".tmp", status.ToString());
        File.Move(path + ".tmp", path);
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
class Dummy : IReleaseFeed {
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
                    var monitor = session.MonitorAsync(child.StandardOutput);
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
    Remove-Item "$work\result"
    Finish (Hidden $helper '') 1
    Write-Output 'PASS: rejects command arguments and unrelated parent'
    [void][IO.Directory]::CreateDirectory("$work\real")
    [void](New-Item -ItemType Junction -Path "$work\junction" -Target "$work\real")
    try { Finish (Hidden "$work\Dummy.exe" 'changed') } finally { [IO.Directory]::Delete("$work\junction") }
    Write-Output 'PASS: changed bytes, changed file ID, junction'
    foreach ($mode in 'cancel','renderer','shutdown','eof','child','busy','cli','lock','readonly','lockedstage','tamper','signature','digest','crash','timeout','renamed','helper','success') {
        $dir = [IO.Directory]::CreateDirectory("$work\$mode")
        $target = Join-Path $dir.FullName 'MultiBridge-V2.exe'
        if ($mode -eq 'renamed') { $target = Join-Path $dir.FullName 'Other.exe' }
        Copy-Item "$work\Dummy.exe" $target
        $hold = $other = $null
        if (Test-Path "$work\result") { Remove-Item "$work\result" }
        try {
            if ($mode -eq 'cli') {
                $other = Hidden $target 'peer'
                Assert ($other.StandardOutput.ReadLineAsync().Result -eq 'ready') 'second instance'
            }
            if ($mode -eq 'lock') { $hold = [IO.File]::OpenRead($target) }
            if ($mode -eq 'readonly') { $dir.Attributes = $dir.Attributes -bor [IO.FileAttributes]::ReadOnly }
            if ($mode -eq 'helper') { [IO.File]::AppendAllText($helper, '!') }
            $p = Hidden $target $mode
            $reply = $p.StandardOutput.ReadLineAsync()
            Finish $p $(if ($mode -eq 'crash') { 17 } else { 0 })
            if ($mode -in 'cancel','renderer','shutdown','eof','child','busy') { Assert ($reply.Result -eq 'declined') "${mode}: unexpected handoff" }
            elseif ($mode -in 'renamed','helper','tamper','readonly','signature','digest','lockedstage') { Assert ($reply.Result -eq 'refused') "${mode}: unexpected acknowledgement" }
            else {
                Assert ($reply.Result -eq 'ack') "missing acknowledgement: $mode"
                $watch = [Diagnostics.Stopwatch]::StartNew()
                while (!(Test-Path "$work\result") -and $watch.ElapsedMilliseconds -lt 15000) { Start-Sleep -Milliseconds 30 }
                Assert (Test-Path "$work\result") "helper timeout: $mode"
                Assert ((Get-Content "$work\result") -eq $(if ($mode -eq 'success') { '0' } else { '1' })) "helper result: $mode"
            }
            $backups = @(Get-ChildItem $dir.FullName -Filter '*.bak')
            if ($mode -eq 'success') {
                Assert ((Get-FileHash $target).Hash -eq $new) 'approvedHash == currentHash'
                Assert ($backups.Count -eq 1 -and (Get-FileHash $backups[0].FullName).Hash -eq $old) 'oldHash == backupHash'
                [IO.File]::Replace($backups[0].FullName, $target, (Join-Path $dir.FullName 'replaced.exe'))
            } else { Assert ($backups.Count -eq 0) "unexpected backup: $mode" }
            Assert ((Get-FileHash $target).Hash -eq $old) "oldHash == currentHash: $mode"
            Write-Output "PASS: $mode"
        } finally {
            if ($other) { $other.StandardInput.Close(); Finish $other }
            if ($hold) { $hold.Dispose() }
            if ($mode -eq 'readonly') { $dir.Attributes = [IO.FileAttributes]::Directory }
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

param([string]$Exe = "$PSScriptRoot\..\ard-multibridge.exe")
$ErrorActionPreference = 'Stop'
$temp = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $temp | Out-Null
$fixtures = @()
try {
    # Real windows with test-only process names. No games or network connections needed.
    $source = @'
using System.Windows.Forms;
public static class Fixture {
    public static void Main(string[] args) {
        if (args.Length != 0 && args[0] == "hidden") { Application.Run(); return; }
        var form = new Form { Text="MultiBridge test fixture", WindowState=FormWindowState.Minimized };
        if (args.Length == 1) form.Shown += (sender, e) => System.IO.File.WriteAllText(args[0], "shown");
        Application.Run(form);
    }
}
'@
    Add-Type -TypeDefinition $source -ReferencedAssemblies System.Windows.Forms -OutputAssembly "$temp\Terraria.exe" -OutputType WindowsApplication
    Copy-Item "$temp\Terraria.exe" "$temp\factorio.exe"
    Copy-Item "$temp\Terraria.exe" "$temp\starbound.exe"
    foreach ($game in @('Terraria','starbound')) {
        $params = @{FilePath="$temp\$game.exe"; PassThru=$true}
        if ($game -eq 'starbound') { $params.ArgumentList = 'hidden' }
        $fixture = Start-Process @params
        $fixtures += $fixture
        if (!$fixture.WaitForInputIdle(6000)) {throw 'Fixture failed to initialize'}
    }
    $env:MB_TEST_SUGGESTIONS='1'
    $env:MB_LATE_FIXTURE="$temp\factorio.exe"
    $env:MB_EXE=(Resolve-Path $Exe).Path
    python "$PSScriptRoot\panel_e2e.py"
    if ($LASTEXITCODE -ne 0) {throw 'Game suggestion test failed'}
} finally {
    foreach ($fixture in $fixtures) {
        if (!$fixture.HasExited) { $fixture.Kill(); $fixture.WaitForExit() }
    }
    Remove-Item -LiteralPath $temp -Force -Recurse
}

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$work = Join-Path ([IO.Path]::GetTempPath()) ('mb-updates-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($work)
try {
    $sources = 'Release.cs','ReleaseFeed.cs','UpdateKey.cs','UpdateStage.cs','UpdateSession.cs' | ForEach-Object { Join-Path "$root\desktop" $_ }
    & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /warnaserror+ /platform:x64 /r:System.Net.Http.dll "/out:$work\Updates.exe" @sources "$PSScriptRoot\Updates.cs"
    if ($LASTEXITCODE) { throw 'Update harness compilation failed.' }
    & "$work\Updates.exe" $work
    if ($LASTEXITCODE) { throw 'Update fixtures failed.' }

    # Dot-source only the signing functions. Never open the production key here.
    . "$root\desktop\sign-release.ps1"
    $exe = Join-Path $work 'MultiBridge-V2.exe'
    Copy-Item -LiteralPath "$work\Updates.exe" -Destination $exe
    $fixture = [Security.Cryptography.RSACng]::new(2048)
    $pin = [Security.Cryptography.RSACng]::new()
    try {
        $rejected = $false
        try { Write-SignedRelease $work '2.0.0' $fixture $pin } catch { $rejected = $_.Exception.Message -eq 'Signing key does not match the public pin.' }
        if (!$rejected -or (Test-Path "$work\manifest.*")) { throw 'Mismatched pin accepted.' }
        $pin.ImportParameters($fixture.ExportParameters($false))
        $wrong = Join-Path $work 'x86'
        [void][IO.Directory]::CreateDirectory($wrong)
        & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /platform:x86 /r:System.Net.Http.dll "/out:$wrong\MultiBridge-V2.exe" @sources "$PSScriptRoot\Updates.cs"
        if ($LASTEXITCODE) { throw 'x86 fixture compilation failed.' }
        $rejected = $false
        try { Write-SignedRelease $wrong '2.0.0' $fixture $pin } catch { $rejected = $_.Exception.Message -eq 'Expected an x64 Windows executable.' }
        if (!$rejected -or (Test-Path "$wrong\manifest.*")) { throw 'Non-x64 build accepted.' }
        Write-SignedRelease $work '2.0.0' $fixture $pin
        $release = [Release]::Verify([IO.File]::ReadAllBytes("$work\manifest.json"), [IO.File]::ReadAllBytes("$work\manifest.sig"), 'v2.0.0', [version]'1.3.0', $pin)
        $file = [IO.File]::OpenRead($exe)
        try { $release.VerifyAsset($file) } finally { $file.Dispose() }
        Write-Output 'PASS: ephemeral signer, pin and asset round trip'
    } finally {
        $pin.Dispose()
        $fixture.Dispose()
    }
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force
}

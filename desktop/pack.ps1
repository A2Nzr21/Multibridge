param([string]$Stage, [string]$Output)
$ErrorActionPreference = 'Stop'
$sdk = Join-Path (Split-Path $Stage) 'packages\microsoft.web.webview2\1.0.4402.50'
$core = Join-Path $sdk 'lib\net462\Microsoft.Web.WebView2.Core.dll'
$forms = Join-Path $sdk 'lib\net462\Microsoft.Web.WebView2.WinForms.dll'
Copy-Item $core,$forms,"$sdk\runtimes\win-x64\native\WebView2Loader.dll" $Stage
Add-Type -AssemblyName System.Drawing,System.IO.Compression.FileSystem
$work = Split-Path $Stage
$package = Get-Content -LiteralPath "$Stage\package.json" -Raw -Encoding UTF8 | ConvertFrom-Json
if ($package.version -cnotmatch '\A[0-9]+\.[0-9]+\.[0-9]+\z' -or
    $package.productName -cnotmatch '\A[A-Za-z0-9][A-Za-z0-9 .-]*\z') {
    throw 'Invalid package version or product name.'
}
$metadata = Join-Path $work 'AssemblyInfo.cs'
@"
using System.Reflection;
[assembly: AssemblyTitle("$($package.productName)")]
[assembly: AssemblyProduct("$($package.productName)")]
[assembly: AssemblyVersion("$($package.version).0")]
[assembly: AssemblyFileVersion("$($package.version).0")]
[assembly: AssemblyInformationalVersion("$($package.version)")]
static class UpdatePaths {
    public static readonly string Root = System.IO.Path.Combine(System.Environment.GetFolderPath(
        System.Environment.SpecialFolder.LocalApplicationData), "KTG", "MultiBridge");
}
"@ | Set-Content -LiteralPath $metadata -Encoding UTF8
$csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$helper = Join-Path $Stage 'ApplyUpdate.exe'
& $csc /nologo /target:winexe /platform:x64 /optimize+ "/out:$helper" $metadata "$PSScriptRoot\ApplyUpdate.cs" "$PSScriptRoot\Release.cs" "$PSScriptRoot\UpdateKey.cs"
if ($LASTEXITCODE) { throw 'Failed to compile the update helper.' }
# Pin the helper in the outer launcher, independent of the extracted cache.
"static class UpdatePackage { public const string HelperHash = `"$((Get-FileHash $helper).Hash)`"; }" | Add-Content -LiteralPath $metadata -Encoding UTF8
$icon = Join-Path $work 'app.ico'
Add-Type -Path "$PSScriptRoot\Brand.cs" -ReferencedAssemblies System.Drawing
[Brand]::Render("$Stage\logo.png", "$Stage\logo-mark.png", $icon)
$zip = Join-Path $work 'app.zip'
[IO.Compression.ZipFile]::CreateFromDirectory($Stage,$zip)
$hash = (Get-FileHash $zip).Hash.Substring(0,24)
$updates = "$PSScriptRoot\Release.cs", "$PSScriptRoot\ReleaseFeed.cs", "$PSScriptRoot\UpdateKey.cs", "$PSScriptRoot\UpdateStage.cs", "$PSScriptRoot\UpdateSession.cs"
& $csc /nologo /target:winexe /main:Launcher /platform:x64 /optimize+ "/out:$Output" "/win32icon:$icon" "/resource:$zip,$hash" /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll /r:System.Net.Http.dll "/r:$core" "/r:$forms" $metadata "$PSScriptRoot\Launcher.cs" "$PSScriptRoot\Window.cs" "$PSScriptRoot\GameWindows.cs" "$PSScriptRoot\ApplyUpdate.cs" "$PSScriptRoot\UpdateHandoff.cs" @updates
exit $LASTEXITCODE

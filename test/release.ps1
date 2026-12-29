param([Parameter(Mandatory)][string]$Directory)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$folder = Get-Item -LiteralPath $Directory
$package = Get-Content -LiteralPath "$root\package.json" -Raw -Encoding UTF8 | ConvertFrom-Json
if ($package.version -cne '2.0.0' -or $package.productName -cne 'MultiBridge V2' -or
    $package.license -cne 'GPL-3.0-only') { throw 'Unexpected V2 package identity.' }

function Get-Asset([string]$Name) {
    $item = $folder.GetFiles($Name)
    if ($item.Count -ne 1 -or $item[0].Name -cne $Name) { throw "Missing release asset: $Name" }
    return $item[0]
}

function Assert-Payload([IO.Compression.ZipArchive]$Zip) {
    # Allow Git's Windows line ending conversion when checking a downloaded release.
    foreach ($name in 'LICENSE','THIRD_PARTY_NOTICES.md','README.md','package.json','package-lock.json') {
        $entry = $Zip.GetEntry($name)
        if (!$entry -or !$entry.Length -or $entry.Length -gt 2MB) { throw "Missing or invalid embedded $name" }
        $reader = [IO.StreamReader]::new($entry.Open())
        try { $actual = $reader.ReadToEnd() } finally { $reader.Dispose() }
        $expected = [IO.File]::ReadAllText((Join-Path $root $name))
        if ($actual.Replace("`r`n", "`n") -cne $expected.Replace("`r`n", "`n")) { throw "Embedded $name differs from source." }
    }
    # Windows PowerShell's Framework ZIP writer can use backslashes.
    $files = @{}
    foreach ($entry in $Zip.Entries) {
        if ($entry.Length) { $files[$entry.FullName.Replace('\', '/')] = $true }
    }
    foreach ($name in 'node.exe','ApplyUpdate.exe','WebView2-LICENSE.txt','WebView2-NOTICE.txt',
        'node_modules/bare-path/NOTICE','node_modules/compact-encoding-net/NOTICE') {
        if (!$files[$name]) { throw "Missing embedded $name" }
    }
    # PowerShell 5.1's ConvertFrom-Json rejects npm's empty root package name.
    Add-Type -AssemblyName System.Web.Extensions
    $parser = [Web.Script.Serialization.JavaScriptSerializer]::new()
    $lock = $parser.DeserializeObject([IO.File]::ReadAllText("$root\package-lock.json"))
    foreach ($path in $lock['packages'].Keys) {
        if (!$path) { continue }
        if (!$files["$path/package.json"]) { throw "Missing embedded package: $path" }
        # These four distributions rely on README or package metadata and our notices.
        if ($path -in 'node_modules/isarray','node_modules/multiplex','node_modules/noise-curve-ed','node_modules/varint') {
            if (!$files["$path/README.md"]) { throw "Missing embedded README for $path" }
        } elseif (!$files["$path/LICENSE"] -and !$files["$path/LICENSE.md"]) {
            throw "Missing embedded license for $path"
        }
    }
}

$exe = Get-Asset 'MultiBridge-V2.exe'
$json = Get-Asset 'manifest.json'
$sig = Get-Asset 'manifest.sig'
Add-Type -AssemblyName System.IO.Compression
Add-Type -Path "$root\desktop\Release.cs", "$root\desktop\UpdateKey.cs"
$pin = [UpdateKey]::Open()
try {
    if ($json.Length -gt [Release]::MaxManifest -or $sig.Length -ne $pin.KeySize / 8) { throw 'Invalid metadata size.' }
    $release = [Release]::Verify([IO.File]::ReadAllBytes($json.FullName), [IO.File]::ReadAllBytes($sig.FullName),
        "v$($package.version)", [version]'1.3.0', $pin)
} finally { $pin.Dispose() }

$file = $exe.OpenRead()
try {
    $release.VerifyAsset($file)
    $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($exe.FullName)
    if ($info.ProductName -cne $package.productName -or $info.ProductVersion -cne $package.version -or
        $info.FileVersion -cne "$($package.version).0") { throw 'Unexpected executable version or product.' }

    # Inspect only verified bytes, without executing the launcher or extracting files.
    $assembly = [Reflection.Assembly]::ReflectionOnlyLoad([IO.File]::ReadAllBytes($exe.FullName))
    $identity = $assembly.GetName()
    if ($identity.ProcessorArchitecture -ne 'Amd64' -or $identity.Version.ToString() -cne $info.FileVersion) {
        throw 'Unexpected launcher architecture or assembly version.'
    }
    $names = $assembly.GetManifestResourceNames()
    if ($names.Count -ne 1) { throw 'Expected a single embedded archive.' }
    $stream = $assembly.GetManifestResourceStream($names[0])
    try {
        $archive = [IO.Compression.ZipArchive]::new($stream, [IO.Compression.ZipArchiveMode]::Read)
        try { Assert-Payload $archive } finally { $archive.Dispose() }
    } finally { $stream.Dispose() }
} finally { $file.Dispose() }
Write-Output "PASS: $($release.Tag) win-x64 $($exe.Name) SHA256 $($release.Sha256), signature and embedded distribution files"

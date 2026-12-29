param([string]$Directory, [switch]$CheckKey)
$ErrorActionPreference = 'Stop'
Add-Type -Path "$PSScriptRoot\Release.cs", "$PSScriptRoot\UpdateKey.cs"

function Assert-Pin([Security.Cryptography.RSA]$Signer, [Security.Cryptography.RSA]$Pin) {
    $actual = $Signer.ExportParameters($false)
    $expected = $Pin.ExportParameters($false)
    if ([Convert]::ToBase64String($actual.Modulus) -cne [Convert]::ToBase64String($expected.Modulus) -or
        [Convert]::ToBase64String($actual.Exponent) -cne [Convert]::ToBase64String($expected.Exponent)) {
        throw 'Signing key does not match the public pin.'
    }
}

function Write-SignedRelease([string]$Folder, [string]$Version, [Security.Cryptography.RSA]$Signer, [Security.Cryptography.RSA]$Pin) {
    Assert-Pin $Signer $Pin
    $exe = Join-Path $Folder ([Release]::AssetName)
    $file = [IO.File]::OpenRead($exe)
    try {
        $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($exe)
        if ($info.ProductName -cne 'MultiBridge V2' -or $info.ProductVersion -cne $Version -or
            $info.FileVersion -cne "$Version.0" -or $file.Length -le 0 -or $file.Length -gt [Release]::MaxSize) {
            throw 'Unexpected MultiBridge build, version or size.'
        }
        $identity = [Reflection.AssemblyName]::GetAssemblyName($exe)
        if ($identity.ProcessorArchitecture -ne 'Amd64') { throw 'Expected an x64 Windows executable.' }
        if ($identity.Version.ToString() -cne $info.FileVersion) { throw 'Unexpected assembly version.' }
        $manifest = [ordered]@{
            version = $Version
            platform = 'win-x64'
            name = [Release]::AssetName
            size = $file.Length
            sha256 = (Get-FileHash -InputStream $file -Algorithm SHA256).Hash.ToLowerInvariant()
        } | ConvertTo-Json -Compress
        $bytes = [Text.Encoding]::UTF8.GetBytes($manifest)
        $proof = $Signer.SignData($bytes, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
        $release = [Release]::Verify($bytes, $proof, "v$Version", [version]'0.0.0', $Pin)
        $release.VerifyAsset($file)

        $json = Join-Path $Folder 'manifest.json'
        $sig = Join-Path $Folder 'manifest.sig'
        if ([IO.File]::Exists($sig)) { throw 'Release signature already exists.' }
        $bodyFile = [IO.File]::Open($json, [IO.FileMode]::CreateNew)
        try {
            $sigFile = [IO.File]::Open($sig, [IO.FileMode]::CreateNew)
            try {
                $bodyFile.Write($bytes, 0, $bytes.Length)
                $sigFile.Write($proof, 0, $proof.Length)
            } finally { $sigFile.Dispose() }
        } finally { $bodyFile.Dispose() }
    } finally { $file.Dispose() }
}

# Tests load these functions with their own ephemeral key pair.
if ($MyInvocation.InvocationName -eq '.') { return }
if ([bool]$Directory -eq [bool]$CheckKey) { throw 'Specify either -CheckKey or -Directory <release folder>.' }

# Open only. If the key is lost, recovery requires a manual update.
$provider = [Security.Cryptography.CngProvider]::MicrosoftSoftwareKeyStorageProvider
$key = [Security.Cryptography.CngKey]::Open('MultiBridge-V2-Release-Signing', $provider, [Security.Cryptography.CngKeyOpenOptions]::Silent)
try {
    if ($key.IsMachineKey -or $key.ExportPolicy -ne 0 -or $key.KeySize -ne 3072 -or
        $key.KeyUsage -ne [Security.Cryptography.CngKeyUsages]::Signing) { throw 'Unexpected signing key policy.' }
    $signer = [Security.Cryptography.RSACng]::new($key)
    try {
        $pin = [UpdateKey]::Open()
        try {
            if ($CheckKey) {
                Assert-Pin $signer $pin
                Write-Output 'PASS: current-user non-exportable signing key matches the public pin.'
            } else {
                $package = Get-Content -LiteralPath "$PSScriptRoot\..\package.json" -Raw -Encoding UTF8 | ConvertFrom-Json
                Write-SignedRelease (Get-Item -LiteralPath $Directory).FullName $package.version $signer $pin
            }
        } finally { $pin.Dispose() }
    } finally { $signer.Dispose() }
} finally { $key.Dispose() }

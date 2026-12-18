# Windows SDK packaging shared by App Installer, the Store and the signing test.
$ErrorActionPreference = 'Stop'
$outputDir = Join-Path $PSScriptRoot '../../../build/windows' -Resolve
$version = (Get-Content -Raw "$PSScriptRoot/../../../package.json" | ConvertFrom-Json).version
if ($version -notmatch '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$' -or
    ($version.Split('.') | Where-Object { [int]$_ -gt 65535 })) {
    throw "Cannot represent $version as a stable Windows version."
}
$sdk = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin" -Directory |
    Where-Object { $_.Name -like '10.*' -and (Test-Path "$($_.FullName)\x64\makeappx.exe") } |
    Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
if (!$sdk) { throw 'Install the Windows SDK including MakeAppx and SignTool.' }
$app = Join-Path $outputDir 'stage\Hypervibe'
$artifacts = Join-Path $outputDir 'signed'
$installer = Join-Path $artifacts 'Hypervibe.appinstaller'
$package = Join-Path $artifacts "Hypervibe-$version-windows-x64.msix"

function Expand-HypervibePreview([string]$Archive, [string]$Stage = "$outputDir\stage") {
    New-Item -ItemType Directory -Path $Stage | Out-Null
    tar.exe -xf $Archive -C $Stage
    if ($LASTEXITCODE -ne 0) { throw 'Windows preview extraction failed.' }
    if ((Get-Content -Raw "$Stage\Hypervibe\server\package.json" | ConvertFrom-Json).version -cne $version) {
        throw 'Preview and installer versions differ.'
    }
}

function Assert-HypervibeUpdate([System.Xml.XmlElement]$Previous, [string]$Publisher) {
    $identity = ([xml](Get-Content -Raw "$PSScriptRoot\AppxManifest.xml")).Package.Identity
    if ($Previous.Publisher -cne $Publisher -or $Previous.Name -cne $identity.Name -or
        $Previous.ProcessorArchitecture -cne $identity.ProcessorArchitecture -or
        [version]$Previous.Version -ge [version]"1.$version") {
        throw 'The new package must update the existing Windows publisher, package and architecture with a higher version.'
    }
}

function New-HypervibePackage([xml]$Manifest, [string]$Root, [string]$Destination) {
    $Manifest.Save("$Root\AppxManifest.xml")

    Add-Type -AssemblyName System.Drawing
    New-Item -ItemType Directory -Path "$Root\Assets", (Split-Path $Destination) | Out-Null
    $icon = [Drawing.Icon]::new("$PSScriptRoot\..\rocket.ico", 64, 64)
    $image = $icon.ToBitmap()
    foreach ($size in @{ Store = 50; Tile = 150; Start = 44 }.GetEnumerator()) {
        $bitmap = [Drawing.Bitmap]::new($image, $size.Value, $size.Value)
        $bitmap.Save("$Root\Assets\$($size.Key).png", [Drawing.Imaging.ImageFormat]::Png)
        $bitmap.Dispose()
    }
    $image.Dispose()
    $icon.Dispose()

    & "$($sdk.FullName)\x64\makeappx.exe" pack /d $Root /p $Destination /h SHA256 /o
    if ($LASTEXITCODE -ne 0) { throw 'MakeAppx failed.' }
}

function New-HypervibeInstaller([string]$Publisher) {
    if ($Publisher -notmatch '^CN=.' -or $Publisher -match '[\r\n]') { throw 'Expected the full certificate subject.' }
    $manifest = [xml](Get-Content -Raw "$PSScriptRoot\AppxManifest.xml")
    $identity = $manifest.Package.Identity
    $identity.Publisher = $Publisher
    # Windows requires a non-zero major, including for our 0.x releases.
    $identity.Version = "1.$version"
    New-HypervibePackage $manifest $app $package

    $feed = [xml](Get-Content -Raw "$PSScriptRoot\Hypervibe.appinstaller")
    $feed.AppInstaller.Version = $identity.Version
    $target = $feed.AppInstaller.MainPackage
    foreach ($field in 'Name', 'Publisher', 'Version', 'ProcessorArchitecture') {
        $target.SetAttribute($field, $identity.GetAttribute($field))
    }
    $target.Uri = "https://github.com/davejohnson/hypervibe/releases/download/v$version/$(Split-Path $package -Leaf)"
    $feed.Save($installer)
}

function Test-HypervibeSignatures([string]$Publisher, [switch]$TestCertificate) {
    # Artifact Signing certificates are short-lived. SignTool returns 2 for
    # a missing timestamp with /tw, which must also stop a public release.
    $options = @('/pa', '/all')
    if (!$TestCertificate) { $options += '/tw' }
    foreach ($file in "$app\Hypervibe.exe", $package) {
        & "$($sdk.FullName)\x64\signtool.exe" verify @options $file
        if ($LASTEXITCODE -ne 0) { throw "Windows does not trust $file" }
    }
    $signature = Get-AuthenticodeSignature -LiteralPath "$app\Hypervibe.exe"
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -cne $Publisher) {
        throw 'Tray publisher differs from the installer publisher.'
    }
}

function Write-HypervibeChecksums {
    foreach ($file in $installer, $package) {
        $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant()
        "$hash  $(Split-Path $file -Leaf)" | Set-Content -Encoding ascii "$file.sha256"
    }
}

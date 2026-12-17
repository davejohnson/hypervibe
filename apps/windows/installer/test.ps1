if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows') {
    throw 'Run this signing test only on a disposable GitHub-hosted Windows runner.'
}
. "$PSScriptRoot/package.ps1"
Expand-HypervibePreview "$outputDir\Hypervibe-windows-x64.zip"

# A test identity exists only for this run. No installer or private key is uploaded.
$cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=Hypervibe packaging test' -KeyAlgorithm RSA -KeyLength 2048 -KeyExportPolicy NonExportable -CertStoreLocation Cert:\CurrentUser\My -NotAfter (Get-Date).AddHours(2)
try {
    $public = Export-Certificate -Cert $cert -FilePath "$outputDir\test.cer"
    Import-Certificate -FilePath $public.FullName -CertStoreLocation Cert:\CurrentUser\Root | Out-Null
    function Invoke-TestSigning([string]$Path) {
        & "$($sdk.FullName)\x64\signtool.exe" sign /sha1 $cert.Thumbprint /fd SHA256 $Path
        if ($LASTEXITCODE -ne 0) { throw "Test signing failed for $Path" }
    }
    Invoke-TestSigning "$app\Hypervibe.exe"
    New-HypervibeInstaller $cert.Subject
    Invoke-TestSigning $package
    Test-HypervibeSignatures $cert.Subject
    Write-HypervibeChecksums

    $unpacked = Join-Path $outputDir 'unpacked'
    & "$($sdk.FullName)\x64\makeappx.exe" unpack /p $package /d $unpacked /o
    if ($LASTEXITCODE -ne 0) { throw 'Could not read signed MSIX.' }
    $manifest = ([xml](Get-Content -Raw "$unpacked\AppxManifest.xml")).Package
    $feed = ([xml](Get-Content -Raw $installer)).AppInstaller
    foreach ($field in 'Name', 'Version', 'Publisher', 'ProcessorArchitecture') {
        if ($manifest.Identity.GetAttribute($field) -cne $feed.MainPackage.GetAttribute($field)) {
            throw "Feed does not match signed MSIX $field"
        }
    }
    if ($feed.Version -cne "1.$version" -or $feed.Version -cne $manifest.Identity.Version -or
        $feed.Uri -cne 'https://github.com/davejohnson/hypervibe/releases/latest/download/Hypervibe.appinstaller' -or
        $feed.MainPackage.Uri -cne "https://github.com/davejohnson/hypervibe/releases/download/v$version/Hypervibe-$version-windows-x64.msix" -or
        $feed.UpdateSettings.OnLaunch.HoursBetweenUpdateChecks -cne '0' -or
        $null -eq $feed.UpdateSettings.AutomaticBackgroundTask -or $null -ne $feed.UpdateSettings.ForceUpdateFromAnyVersion) {
        throw 'Invalid update policy or download address.'
    }
    $task = $manifest.Applications.Application.Extensions.Extension.StartupTask
    if ($task.Enabled -cne 'false' -or $task.TaskId -cne 'HypervibeTray' -or
        $manifest.Properties.FileSystemWriteVirtualization -cne 'disabled') { throw 'Invalid startup or profile behavior.' }
    foreach ($file in 'Hypervibe.exe', 'Hypervibe.mcpb', 'node.exe', 'server\dist\index.js') {
        if ((Get-FileHash "$app\$file").Hash -ne (Get-FileHash "$unpacked\$file").Hash) { throw "Changed payload: $file" }
    }
    & "$unpacked\node.exe" "$unpacked\server\dist\index.js" --help
    if ($LASTEXITCODE -ne 0) { throw 'Packaged runtime failed.' }
} finally {
    Remove-Item -LiteralPath "Cert:\CurrentUser\Root\$($cert.Thumbprint)" -ErrorAction Continue
    Remove-Item -LiteralPath "Cert:\CurrentUser\My\$($cert.Thumbprint)" -DeleteKey
}

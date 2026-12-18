if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows') {
    throw 'Run this signing test only on a disposable GitHub-hosted Windows runner.'
}
. "$PSScriptRoot/package.ps1"
Expand-HypervibePreview "$outputDir\Hypervibe-windows-x64.zip"

# A test identity exists only for this run. No installer or private key is uploaded.
$options = @{
    KeyAlgorithm = 'RSA'; KeyLength = 2048; KeyExportPolicy = 'NonExportable'
    CertStoreLocation = 'Cert:\CurrentUser\My'; HashAlgorithm = 'SHA256'
}
# Only the ephemeral CA is a trust anchor. Restrict it to code signing.
$ca = New-SelfSignedCertificate @options -Type Custom -Subject 'CN=Hypervibe CI test CA' -KeyUsage CertSign,CRLSign -TextExtension @('2.5.29.19={critical}{text}CA=1&pathlength=0','2.5.29.37={text}1.3.6.1.5.5.7.3.3') -NotAfter (Get-Date).AddHours(2)
$cert = $null
try {
    $cert = New-SelfSignedCertificate @options -Type CodeSigningCert -Subject 'CN=Hypervibe packaging test' -Signer $ca -NotAfter (Get-Date).AddHours(1)
    $public = Export-Certificate -Cert $ca -FilePath "$outputDir\test.cer"
    Import-Certificate -FilePath $public.FullName -CertStoreLocation Cert:\LocalMachine\Root | Out-Null
    function Invoke-TestSigning([string]$Path) {
        & "$($sdk.FullName)\x64\signtool.exe" sign /sha1 $cert.Thumbprint /fd SHA256 $Path
        if ($LASTEXITCODE -ne 0) { throw "Test signing failed for $Path" }
    }
    Invoke-TestSigning "$app\Hypervibe.exe"
    New-HypervibeInstaller $cert.Subject
    Invoke-TestSigning $package
    Test-HypervibeSignatures $cert.Subject -TestCertificate
    $rejected = $false
    try { Test-HypervibeSignatures $cert.Subject } catch { $rejected = $LASTEXITCODE -eq 2 }
    if (!$rejected) { throw 'An untimestamped test signature passed the public release check.' }
    Write-HypervibeChecksums

    $unpacked = Join-Path $outputDir 'unpacked'
    & "$($sdk.FullName)\x64\makeappx.exe" unpack /p $package /d $unpacked /o
    if ($LASTEXITCODE -ne 0) { throw 'Could not read signed MSIX.' }
    $manifest = ([xml](Get-Content -Raw "$unpacked\AppxManifest.xml")).Package
    $feed = ([xml](Get-Content -Raw $installer)).AppInstaller
    $previous = $feed.MainPackage.CloneNode($true)
    $previous.Version = '1.0.0.0'
    Assert-HypervibeUpdate $previous $cert.Subject
    foreach ($field in 'Publisher', 'Name', 'ProcessorArchitecture', 'Version') {
        $wrong = $previous.CloneNode($true)
        $wrong.SetAttribute($field, $(if ($field -eq 'Version') { $feed.Version } else { 'different' }))
        $refused = $false
        try { Assert-HypervibeUpdate $wrong $cert.Subject } catch { $refused = $true }
        if (!$refused) { throw "Accepted an incompatible $field." }
    }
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

    # Simulate a previously shipped version with the same package family.
    $old = [xml](Get-Content -Raw "$app\AppxManifest.xml")
    $old.Package.Identity.Version = '1.0.0.0'
    $old.Save("$app\AppxManifest.xml")
    & "$($sdk.FullName)\x64\makeappx.exe" pack /d $app /p "$outputDir\previous.msix" /h SHA256 /o
    if ($LASTEXITCODE -ne 0) { throw 'Could not create the previous-version fixture.' }
    Invoke-TestSigning "$outputDir\previous.msix"
    # Build outside the packages so the test probe never ships.
    go -C "$PSScriptRoot\.." test -c -tags storetest -o "$unpacked\probe.exe" .
    if ($LASTEXITCODE -ne 0) { throw 'Cannot compile the package test probe.' }
    # Use the inbox Appx module on Windows PowerShell.
    powershell.exe -NoProfile -NonInteractive -File "$PSScriptRoot\deployment-test.ps1" -Directory $outputDir -Version $manifest.Identity.Version
    if ($LASTEXITCODE -ne 0) { throw 'Windows installation test failed.' }

    $product = @{
        name = 'Test.HypervibeStore'; publisher = $cert.Subject
        publisherDisplayName = 'Test & Co'; displayName = 'Hypervibe Store Test'
    }
    $archive = "$outputDir\Hypervibe-windows-x64.zip"
    foreach ($field in $product.Keys) {
        $bad = $product.Clone()
        $bad[$field] = ' '
        $refused = $false
        try { & "$PSScriptRoot\store.ps1" $archive ($bad | ConvertTo-Json) }
        catch { $refused = $_.Exception.Message -eq "Check Store identity field $field." }
        if (!$refused) { throw "Accepted a blank Store $field." }
    }
    & "$PSScriptRoot\store.ps1" $archive ($product | ConvertTo-Json)
    $store = "$outputDir\store\Hypervibe-$version-store-x64.msix"
    if (@(Get-ChildItem "$outputDir\store").Count -ne 1) { throw 'Unexpected Store artifacts.' }
    $contents = "$outputDir\store-unpacked"
    & "$($sdk.FullName)\x64\makeappx.exe" unpack /p $store /d $contents
    if ($LASTEXITCODE -ne 0) { throw 'Cannot unpack Store upload.' }
    $msix = ([xml](Get-Content -Raw "$contents\AppxManifest.xml")).Package
    $expected = [version]$version
    if ($msix.Identity.Name -cne $product.name -or $msix.Identity.Publisher -cne $product.publisher -or
        $msix.Identity.Version -cne "$($expected.Major + 1).$($expected.Minor).$($expected.Build).0" -or
        $msix.Properties.PublisherDisplayName -cne $product.publisherDisplayName -or
        $msix.Properties.DisplayName -cne $product.displayName -or
        $msix.Applications.Application.VisualElements.DisplayName -cne $product.displayName -or
        $msix.Applications.Application.Extensions.Extension.StartupTask.Enabled -cne 'false' -or
        ($msix.Capabilities.Capability.Name -join ',') -cne 'runFullTrust' -or
        $null -ne $msix.Properties.FileSystemWriteVirtualization -or (Test-Path "$contents\AppxSignature.p7x")) {
        throw 'Unexpected Store identity, version, capability, startup or signature.'
    }
    # Only the disposable copy is signed. The test probe must never ship.
    $copy = "$outputDir\store-test.msix"
    Copy-Item $store $copy
    Invoke-TestSigning $copy
    Copy-Item "$unpacked\probe.exe" "$contents\probe.exe"
    powershell.exe -NoProfile -NonInteractive -File "$PSScriptRoot\deployment-test.ps1" -Directory $outputDir -Version $msix.Identity.Version -Store
    if ($LASTEXITCODE -ne 0) { throw 'Store package installation test failed.' }
} finally {
    Remove-Item -LiteralPath "Cert:\LocalMachine\Root\$($ca.Thumbprint)" -ErrorAction Continue
    Remove-Item -LiteralPath "Cert:\CurrentUser\My\$($ca.Thumbprint)" -DeleteKey
    if ($cert) { Remove-Item -LiteralPath "Cert:\CurrentUser\My\$($cert.Thumbprint)" -DeleteKey }
}

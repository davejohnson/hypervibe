param([string]$Directory, [string]$Version, [switch]$Store)

$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows') {
    throw 'This test installs a disposable package on a GitHub-hosted Windows runner only.'
}
$name = if ($Store) { 'Test.HypervibeStore' } else { 'Hypervibe.Desktop' }
if (Get-AppxPackage -Name $name) { throw 'Unexpected pre-existing installation.' }
try {
    if ($Store) {
        Add-AppxPackage -Path "$Directory\store-test.msix"
        $probe = "$Directory\store-unpacked\probe.exe"
    } else {
        $file = "$Directory\local.appinstaller"
        $document = [xml](Get-Content -Raw "$Directory\signed\Hypervibe.appinstaller")
        $document.AppInstaller.Uri = ([uri]$file).AbsoluteUri
        $msix = (Get-Item "$Directory\signed\*.msix").FullName
        $document.AppInstaller.MainPackage.Uri = ([uri]$msix).AbsoluteUri
        $document.Save($file)
        Add-AppxPackage -Path "$Directory\previous.msix"
        $before = Get-AppxPackage -Name $name
        if ($before.Version -ne '1.0.0.0') { throw 'Previous package was not registered.' }

        # The previous installer wrote these files outside its package. Leave
        # them in place for the subsequent switch to the Store edition.
        New-Item -ItemType Directory -Path "$env:APPDATA\Hypervibe", "$env:LOCALAPPDATA\Hypervibe\Claude" | Out-Null
        Set-Content "$env:APPDATA\Hypervibe\project.txt" 'C:\Previous Project' -Encoding ASCII -NoNewline
        Set-Content "$env:LOCALAPPDATA\Hypervibe\Claude\Hypervibe.mcpb" 'previous extension' -Encoding ASCII
        Add-AppxPackage -AppInstallerFile -Path $file
        $probe = "$Directory\unpacked\probe.exe"
    }
    $after = Get-AppxPackage -Name $name
    if ($after.Version -ne $Version -or (!$Store -and $after.PackageFamilyName -ne $before.PackageFamilyName)) {
        throw 'Windows did not register the expected package version and family.'
    }

    # Start the test inside the package. The outside reader must observe
    # the final atomic rename and read exactly what the app gave Claude.
    $data = "$env:LOCALAPPDATA\Packages\$($after.PackageFamilyName)"
    $extension = "$data\LocalState\Claude\Hypervibe.mcpb"
    $watcher = [IO.FileSystemWatcher]::new("$env:LOCALAPPDATA\Packages", 'Hypervibe.mcpb')
    $watcher.IncludeSubdirectories = $true
    try {
        Register-ObjectEvent $watcher Renamed -SourceIdentifier ClaudeExport | Out-Null
        $watcher.EnableRaisingEvents = $true
        Invoke-CommandInDesktopPackage -PackageFamilyName $after.PackageFamilyName -AppId Hypervibe -Command $probe -Args '-test.run=TestPackagedHandoff'
        if (!(Wait-Event -SourceIdentifier ClaudeExport -Timeout 30)) { throw 'No extension exported from the package.' }
    } finally {
        Unregister-Event -SourceIdentifier ClaudeExport
        $watcher.Dispose()
    }
    if ((Get-FileHash $extension).Hash -ne (Get-FileHash "$($after.InstallLocation)\Hypervibe.mcpb").Hash) {
        throw 'The exported Claude extension differs from the installed copy.'
    }
} finally {
    $current = Get-AppxPackage -Name $name
    if ($current) { Remove-AppxPackage -Package $current.PackageFullName }
    if (Get-AppxPackage -Name $name) { throw 'Windows did not uninstall Hypervibe.' }
}

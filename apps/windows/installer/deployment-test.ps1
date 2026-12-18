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
        $installed = Get-AppxPackage -Name $name
        if ($installed.Version -ne $Version) { throw 'Store package registration failed.' }
        $data = "$env:LOCALAPPDATA\Packages\$($installed.PackageFamilyName)"
        $file = "$data\LocalState\Claude\Hypervibe.mcpb"
        $probe = "$Directory\store-unpacked\probe.exe"
        # The command starts asynchronously. Export publishes by atomic rename.
        $watcher = [IO.FileSystemWatcher]::new("$env:LOCALAPPDATA\Packages", 'Hypervibe.mcpb')
        $watcher.IncludeSubdirectories = $true
        try {
            Register-ObjectEvent $watcher Renamed -SourceIdentifier ClaudeExport | Out-Null
            $watcher.EnableRaisingEvents = $true
            Invoke-CommandInDesktopPackage -PackageFamilyName $installed.PackageFamilyName -AppId Hypervibe -Command $probe -Args '-test.run=TestStoreHandoff'
            if (!(Wait-Event -SourceIdentifier ClaudeExport -Timeout 30)) { throw 'No extension exported from the Store package.' }
        } finally {
            Unregister-Event -SourceIdentifier ClaudeExport
            $watcher.Dispose()
        }
        if ((Get-FileHash $file).Hash -ne (Get-FileHash "$($installed.InstallLocation)\Hypervibe.mcpb").Hash) {
            throw 'The exported Claude extension differs from the installed copy.'
        }
        return
    }
    $file = "$Directory\local.appinstaller"
    $document = [xml](Get-Content -Raw "$Directory\signed\Hypervibe.appinstaller")
    $document.AppInstaller.Uri = ([uri]$file).AbsoluteUri
    $msix = (Get-Item "$Directory\signed\*.msix").FullName
    $document.AppInstaller.MainPackage.Uri = ([uri]$msix).AbsoluteUri
    $document.Save($file)
    Add-AppxPackage -Path "$Directory\previous.msix"
    $before = Get-AppxPackage -Name $name
    if ($before.Version -ne '1.0.0.0') { throw 'Previous package was not registered.' }
    Add-AppxPackage -AppInstallerFile -Path $file
    $after = Get-AppxPackage -Name $name
    if ($after.Version -ne $Version -or $after.PackageFamilyName -ne $before.PackageFamilyName) {
        throw 'Windows did not upgrade the existing app.'
    }
} finally {
    $current = Get-AppxPackage -Name $name
    if ($current) { Remove-AppxPackage -Package $current.PackageFullName }
    if (Get-AppxPackage -Name $name) { throw 'Windows did not uninstall Hypervibe.' }
}

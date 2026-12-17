param([string]$Directory, [string]$Version)

$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows') {
    throw 'This test installs a disposable package on a GitHub-hosted Windows runner only.'
}
$name = 'Hypervibe.Desktop'
if (Get-AppxPackage -Name $name) { throw 'Unexpected pre-existing installation.' }
$file = "$Directory\local.appinstaller"
$document = [xml](Get-Content -Raw "$Directory\signed\Hypervibe.appinstaller")
$document.AppInstaller.Uri = ([uri]$file).AbsoluteUri
$msix = (Get-Item "$Directory\signed\*.msix").FullName
$document.AppInstaller.MainPackage.Uri = ([uri]$msix).AbsoluteUri
$document.Save($file)
try {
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
}
if (Get-AppxPackage -Name $name) { throw 'Windows did not uninstall Hypervibe.' }

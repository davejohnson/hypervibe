param([string]$Archive, [string]$IdentityJson)

. "$PSScriptRoot/package.ps1"

try { $product = ConvertFrom-Json -InputObject $IdentityJson -AsHashtable -ErrorAction Stop }
catch { throw 'Set WINDOWS_STORE_IDENTITY to the Product identity JSON from the Store guide.' }
$fields = 'name', 'publisher', 'publisherDisplayName', 'displayName'
if ($product -isnot [System.Collections.IDictionary] -or $product.Count -ne $fields.Count) {
    throw 'Expected the four Store identity fields.'
}
foreach ($field in $fields) {
    $value = $product[$field]
    if ($value -isnot [string] -or !$value.Trim() -or $value -cne $value.Trim() -or $value -match '[\x00-\x1f<>]') {
        throw "Check Store identity field $field."
    }
}
if ($product.name -cnotmatch '^[A-Za-z0-9.-]{3,50}$' -or $product.publisher -cnotmatch '^CN=\S') {
    throw 'Use the exact package name and publisher from Partner Center.'
}

# The Store owns the fourth component. Offset the major so 0.x and 1.x
# remain distinct and even a patch release can upgrade a Store revision.
$release = [version]$version
if ($release.Major -eq 65535) { throw 'Store version exceeds the Windows major version limit.' }
$manifest = [xml](Get-Content -Raw "$PSScriptRoot\AppxManifest.xml")
$identity = $manifest.Package.Identity
$identity.Name = $product.name
$identity.Publisher = $product.publisher
$identity.Version = "$($release.Major + 1).$($release.Minor).$($release.Build).0"
$properties = $manifest.Package.Properties
$properties.PublisherDisplayName = $product.publisherDisplayName
$properties.DisplayName = $product.displayName
$application = $manifest.Package.Applications.Application
$application.VisualElements.DisplayName = $product.displayName
$application.Extensions.Extension.StartupTask.DisplayName = $product.displayName

# The extension is exported into the package's own LocalState folder.
$null = $properties.RemoveChild($properties.SelectSingleNode("*[local-name()='FileSystemWriteVirtualization']"))
$caps = $manifest.Package.Capabilities
$null = $caps.RemoveChild($caps.SelectSingleNode("*[@Name='unvirtualizedResources']"))

$stage = "$outputDir\store-stage"
Expand-HypervibePreview $Archive $stage
New-HypervibePackage $manifest "$stage\Hypervibe" "$outputDir\store\Hypervibe-$version-store-x64.msix"

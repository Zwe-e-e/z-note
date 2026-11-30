# Stage only the reviewed AI plugin files. No notebooks, dependencies or credentials.
# This prepares a local marketplace; it does not install, publish or start anything.
param()

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$projectRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$sourceRoot = Join-Path $projectRoot 'integrations\z-note-mcp'
$releaseRoot = [IO.Path]::GetFullPath((Join-Path $projectRoot '.public-release'))
$marketplaceRoot = [IO.Path]::GetFullPath((Join-Path $releaseRoot 'z-note-local'))
$pluginRoot = Join-Path $marketplaceRoot 'plugins\z-note-mcp'
$catalogRelative = '.agents/plugins/marketplace.json'

if (-not $marketplaceRoot.StartsWith($releaseRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'The plugin staging directory must remain inside .public-release.'
}

[string[]]$pluginFiles = @(
    'plugin.json'
    'mcp.json'
    'README.md'
    'assets/icon.png'
    'skills/z-note/SKILL.md'
    'dist/server.mjs'
    'dist/THIRD_PARTY_NOTICES.txt'
    'LICENSE'
)

$allowed = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
[void]$allowed.Add($catalogRelative)
$sources = @{}
foreach ($relative in $pluginFiles) {
    $source = if ($relative -eq 'LICENSE') { Join-Path $projectRoot 'LICENSE' } else { Join-Path $sourceRoot $relative }
    if (-not [IO.File]::Exists($source)) { throw "Required plugin file is missing: $source. Build the server bundle first." }
    $item = Get-Item -LiteralPath $source -Force
    if ($item.PSObject.Properties.Name -contains 'LinkType' -and $item.LinkType) { throw "Plugin source must be a regular file: $source" }
    $sources[$relative] = $source
    [void]$allowed.Add('plugins/z-note-mcp/' + $relative)
}

# Refuse an unexpected existing tree instead of deleting or carrying along extras.
if (Test-Path -LiteralPath $marketplaceRoot) {
    $rootItem = Get-Item -LiteralPath $marketplaceRoot -Force
    if (-not $rootItem.PSIsContainer -or ($rootItem.PSObject.Properties.Name -contains 'LinkType' -and $rootItem.LinkType)) {
        throw 'The existing staging path must be a regular directory.'
    }
    foreach ($item in Get-ChildItem -LiteralPath $marketplaceRoot -Force -Recurse) {
        if ($item.PSObject.Properties.Name -contains 'LinkType' -and $item.LinkType) { throw "Staging directory contains a link: $($item.FullName)" }
        if ($item.PSIsContainer) { continue }
        $relative = $item.FullName.Substring($marketplaceRoot.Length + 1).Replace('\', '/')
        if (-not $allowed.Contains($relative)) { throw "Unexpected staging file: $relative. It was not removed or published." }
    }
}

$manifest = Get-Content -LiteralPath $sources['plugin.json'] -Raw | ConvertFrom-Json
$mcp = Get-Content -LiteralPath $sources['mcp.json'] -Raw | ConvertFrom-Json
if ($manifest.'$schema' -ne 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json' -or $manifest.name -ne 'z-note-mcp') {
    throw 'Unexpected portable plugin identity or schema.'
}
if ($manifest.extensions.'com.openai'.interface.shortDescription.Length -gt 30) { throw 'Plugin subtitle is too long.' }
if ($mcp.'$schema' -ne 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json' -or
    @($mcp.mcpServers.PSObject.Properties).Count -ne 1 -or
    $mcp.mcpServers.'z-note'.type -ne 'stdio' -or $mcp.mcpServers.'z-note'.command -ne 'node' -or
    ($mcp.mcpServers.'z-note'.args -join '|') -ne '${PLUGIN_ROOT}/dist/server.mjs|--stdio') {
    throw 'Plugin MCP configuration must point to the reviewed bundled stdio server.'
}

foreach ($relative in $pluginFiles) {
    $destination = [IO.Path]::GetFullPath((Join-Path $pluginRoot $relative))
    if (-not $destination.StartsWith($pluginRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'A plugin destination escaped the staging directory.'
    }
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $destination))
    Copy-Item -LiteralPath $sources[$relative] -Destination $destination -Force
    if ((Get-FileHash -LiteralPath $sources[$relative] -Algorithm SHA256).Hash -ne
        (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash) { throw "Staged file differs from its source: $relative" }
}

# Official local marketplace shape: source.path is relative to marketplaceRoot.
$catalog = [ordered]@{
    name = 'z-note-local'
    interface = @{ displayName = 'Z Note Local' }
    plugins = @(@{
        name = 'z-note-mcp'
        source = @{ source = 'local'; path = './plugins/z-note-mcp' }
        policy = @{ installation = 'AVAILABLE'; authentication = 'ON_INSTALL' }
        category = 'Productivity'
    })
}
$catalogPath = Join-Path $marketplaceRoot $catalogRelative
[void][IO.Directory]::CreateDirectory((Split-Path -Parent $catalogPath))
[IO.File]::WriteAllText($catalogPath, ($catalog | ConvertTo-Json -Depth 6) + "`n", [Text.UTF8Encoding]::new($false))
$writtenCatalog = Get-Content -LiteralPath $catalogPath -Raw | ConvertFrom-Json
if ($writtenCatalog.name -ne 'z-note-local' -or @($writtenCatalog.plugins).Count -ne 1 -or
    $writtenCatalog.plugins[0].source.source -ne 'local' -or
    $writtenCatalog.plugins[0].source.path -ne './plugins/z-note-mcp') { throw 'Staged marketplace verification failed.' }

$actualFiles = @(Get-ChildItem -LiteralPath $marketplaceRoot -Force -Recurse -File)
if ($actualFiles.Count -ne $allowed.Count) { throw 'The staged file count does not match the explicit allowlist.' }
foreach ($item in $actualFiles) {
    $relative = $item.FullName.Substring($marketplaceRoot.Length + 1).Replace('\', '/')
    if (-not $allowed.Contains($relative)) { throw "Unexpected staged file: $relative" }
}

[pscustomobject]@{
    MarketplaceRoot = $marketplaceRoot
    PluginRoot = $pluginRoot
    PluginVersion = $manifest.version
    FileCount = $actualFiles.Count
    Installed = $false
    RegisterCommand = "codex plugin marketplace add '$($marketplaceRoot.Replace("'", "''"))' --json"
    InstallCommand = 'codex plugin add z-note-mcp@z-note-local --json'
}

# Prepare the optional Codex payload for the full portable ZIP.
# Does not install a plugin, start a server, or read notebook data.
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$projectRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$staged = & (Join-Path $PSScriptRoot 'prepare-ai-plugin.ps1')
$destinationRoot = [IO.Path]::GetFullPath((Join-Path $projectRoot 'app\codex'))
[string[]]$payload = @(
    '.agents/plugins/marketplace.json',
    'plugins/z-note-mcp/plugin.json',
    'plugins/z-note-mcp/mcp.json',
    'plugins/z-note-mcp/README.md',
    'plugins/z-note-mcp/LICENSE',
    'plugins/z-note-mcp/assets/icon.png',
    'plugins/z-note-mcp/skills/z-note/SKILL.md',
    'plugins/z-note-mcp/dist/server.mjs',
    'plugins/z-note-mcp/dist/THIRD_PARTY_NOTICES.txt'
)
$allowed = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($relative in $payload) { [void]$allowed.Add($relative) }
[void]$allowed.Add('install.ps1')

if (Test-Path -LiteralPath $destinationRoot) {
    foreach ($item in @((Get-Item -LiteralPath $destinationRoot -Force)) + @(Get-ChildItem -LiteralPath $destinationRoot -Force -Recurse)) {
        if ($item.PSObject.Properties.Name -contains 'LinkType' -and $item.LinkType) { throw "Portable plugin staging cannot use links: $($item.FullName)" }
        if ($item.PSIsContainer) { continue }
        $relative = $item.FullName.Substring($destinationRoot.Length + 1).Replace('\', '/')
        if (-not $allowed.Contains($relative)) { throw "Unexpected portable plugin file: $relative. It was not removed or packaged." }
    }
}
foreach ($relative in $payload) {
    $source = Join-Path $staged.MarketplaceRoot $relative
    $destination = [IO.Path]::GetFullPath((Join-Path $destinationRoot $relative))
    if (-not $destination.StartsWith($destinationRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'Portable plugin path escaped app/codex.' }
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $destination))
    [IO.File]::Copy($source, $destination, $true)
    if ((Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash) { throw "Portable plugin verification failed: $relative" }
}
[pscustomobject]@{
    PayloadRoot = $destinationRoot
    PluginVersion = $staged.PluginVersion
    MarketplaceFileCount = $payload.Count
    Installed = $false
}

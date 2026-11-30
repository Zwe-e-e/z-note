# Optional, per-user Z Note plugin installation. Never reads notebook data.
# -CheckOnly validates prerequisites and the package without writing files/configuration.
[CmdletBinding()]
param(
    [switch]$CheckOnly,
    [switch]$AcceptInstall,
    [string]$CodexPath,
    [string]$NodePath,
    [string]$LocalDataRoot
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$marketplaceName = 'z-note-local'
$pluginId = 'z-note-mcp@z-note-local'
$catalogRelative = '.agents/plugins/marketplace.json'
$pluginRelative = 'plugins/z-note-mcp/'
[string[]]$payload = @(
    '.agents/plugins/marketplace.json',
    'plugins/z-note-mcp/plugin.json', 'plugins/z-note-mcp/mcp.json',
    'plugins/z-note-mcp/README.md', 'plugins/z-note-mcp/LICENSE',
    'plugins/z-note-mcp/assets/icon.png', 'plugins/z-note-mcp/skills/z-note/SKILL.md',
    'plugins/z-note-mcp/dist/server.mjs', 'plugins/z-note-mcp/dist/THIRD_PARTY_NOTICES.txt'
)
$utf8 = [Text.UTF8Encoding]::new($false)

function Quote-NativeArgument([string]$Value) {
    # Windows CommandLineToArgvW quoting: backslashes before quotes/end must double.
    if ($Value -notmatch '[\s"]' -and $Value.Length -gt 0) { return $Value }
    return '"' + ([regex]::Replace($Value, '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
}
function Invoke-Native([string]$Executable, [string[]]$Arguments) {
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $Executable
    $start.Arguments = (($Arguments | ForEach-Object { Quote-NativeArgument $_ }) -join ' ')
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $start
    try {
        if (-not $process.Start()) { throw 'The prerequisite command could not start.' }
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(60000)) { $process.Kill(); throw 'The prerequisite command timed out. Close any setup prompt and try again.' }
        [pscustomobject]@{ ExitCode = $process.ExitCode; Output = $stdout.GetAwaiter().GetResult(); Error = $stderr.GetAwaiter().GetResult() }
    } finally { $process.Dispose() }
}
function Find-Executables([string]$Name, [string]$ExplicitPath) {
    if ($ExplicitPath) {
        $resolved = [IO.Path]::GetFullPath($ExplicitPath)
        if (-not [IO.File]::Exists($resolved) -or [IO.Path]::GetExtension($resolved) -ine '.exe') { throw "$Name must point to an existing Windows executable." }
        if ($Name -eq 'node' -and $resolved -match '(?i)[\\/]WindowsApps[\\/]') { throw 'Use a standalone Node.js 22 or later installation from https://nodejs.org/en/download. A bundled WindowsApps runtime can move when Codex updates.' }
        return $resolved
    }
    $candidates = [Collections.Generic.List[string]]::new()
    foreach ($command in @(Get-Command ($Name + '.exe') -CommandType Application -All -ErrorAction SilentlyContinue)) { $candidates.Add($command.Source) }
    if ($Name -eq 'node') {
        if ($env:ProgramFiles) { $candidates.Add((Join-Path $env:ProgramFiles 'nodejs\node.exe')) }
        if (${env:ProgramFiles(x86)}) { $candidates.Add((Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe')) }
        if ($env:LOCALAPPDATA) { $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')) }
    } elseif ($env:LOCALAPPDATA) {
        $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\Codex\resources\codex.exe'))
        $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\Codex\app\resources\codex.exe'))
    }
    if ($Name -eq 'codex' -and (Get-Command Get-AppxPackage -ErrorAction SilentlyContinue)) {
        $appPackages = @()
        try { $appPackages = @(Get-AppxPackage -Name 'OpenAI.Codex*' -ErrorAction Stop | Sort-Object Version -Descending) } catch { Write-Verbose 'Windows package discovery is unavailable; checking command paths and standard install locations.' }
        foreach ($package in $appPackages) {
            if (-not $package.InstallLocation) { continue }
            $candidates.Add((Join-Path $package.InstallLocation 'app\resources\codex.exe'))
        }
    }
    if ($Name -eq 'codex' -and $env:APPDATA) {
        $npmPackage = Join-Path $env:APPDATA 'npm\node_modules\@openai\codex'
        if (Test-Path -LiteralPath $npmPackage -PathType Container) {
            foreach ($binary in @(Get-ChildItem -LiteralPath $npmPackage -Recurse -File -Filter 'codex.exe' -ErrorAction SilentlyContinue)) { $candidates.Add($binary.FullName) }
        }
    }
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($candidate in $candidates) {
        # Codex's versioned WindowsApps Node path may disappear after an app update.
        if ($Name -eq 'node' -and $candidate -match '(?i)[\\/]WindowsApps[\\/]') { continue }
        if ([IO.File]::Exists($candidate) -and $seen.Add($candidate)) { $candidate }
    }
}
function Assert-RegularPath([string]$Root, [string]$Relative, [switch]$Required) {
    $rootPath = [IO.Path]::GetFullPath($Root).TrimEnd('\', '/')
    $full = [IO.Path]::GetFullPath((Join-Path $rootPath $Relative))
    if (-not $full.StartsWith($rootPath + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'A setup path escaped its expected folder.' }
    $current = $full
    while ($current -and $current.Length -ge $rootPath.Length) {
        if (Test-Path -LiteralPath $current) {
            $item = Get-Item -LiteralPath $current -Force
            if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -and
                $item.PSObject.Properties.Name -contains 'LinkType' -and $item.LinkType) { throw "Setup cannot use a linked path: $current" }
        }
        if ($current -eq $rootPath) { break }
        $current = Split-Path -Parent $current
    }
    if ($Required -and -not [IO.File]::Exists($full)) { throw "The portable package is incomplete: $Relative. Extract the full ZIP again." }
    return $full
}
function Read-Json([string]$Path) { return (Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json) }
function Get-Hash([string]$Path) { return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }
function Fail-Tool($Result, [string]$What) {
    if ($Result.ExitCode -ne 0) { throw "$What failed. Open Codex once, update it if needed, and retry setup. No notebook files were changed. $($Result.Error.Trim())" }
}
function Show-Prerequisite([string]$Name, [string]$Url) {
    Write-Host "$Name was not found or is too old."
    Write-Host "Get it from $Url"
    Write-Host 'After installing it, open it once, then run this setup again.'
    if (-not $CheckOnly -and -not $AcceptInstall) {
        if ((Read-Host 'Open the official download page now? [y/N]') -match '^(y|yes)$') { Start-Process -FilePath $Url }
    }
}

try {
    $sourceRoot = [IO.Path]::GetFullPath($PSScriptRoot)
    $sourceFiles = @{}
    foreach ($relative in $payload) { $sourceFiles[$relative] = Assert-RegularPath $sourceRoot $relative -Required }
    $catalog = Read-Json $sourceFiles[$catalogRelative]
    $manifest = Read-Json $sourceFiles[($pluginRelative + 'plugin.json')]
    $mcp = Read-Json $sourceFiles[($pluginRelative + 'mcp.json')]
    if ($catalog.name -ne $marketplaceName -or @($catalog.plugins).Count -ne 1 -or
        $catalog.plugins[0].name -ne 'z-note-mcp' -or $catalog.plugins[0].source.source -ne 'local' -or
        $catalog.plugins[0].source.path -ne './plugins/z-note-mcp') { throw 'Unexpected plugin marketplace. Setup stopped.' }
    if ($manifest.name -ne 'z-note-mcp' -or $manifest.version -notmatch '^\d+\.\d+\.\d+$' -or
        $manifest.'$schema' -ne 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json') { throw 'Unexpected plugin identity. Setup stopped.' }
    if (@($mcp.mcpServers.PSObject.Properties).Count -ne 1 -or $mcp.mcpServers.'z-note'.command -ne 'node' -or
        $mcp.mcpServers.'z-note'.type -ne 'stdio' -or ($mcp.mcpServers.'z-note'.args -join '|') -ne '${PLUGIN_ROOT}/dist/server.mjs|--stdio' -or
        $mcp.mcpServers.'z-note'.cwd -ne '${PLUGIN_ROOT}') { throw 'Unexpected AI server command. Setup stopped.' }
    $codex = Find-Executables 'codex' $CodexPath | Select-Object -First 1
    if (-not $codex) { Show-Prerequisite 'Codex for Windows' 'https://developers.openai.com/codex/app/'; exit 2 }
    $node = $null
    $nodeVersion = $null
    foreach ($candidate in @(Find-Executables 'node' $NodePath)) {
        try {
            $version = Invoke-Native $candidate @('--version')
            if ($version.ExitCode -eq 0 -and $version.Output.Trim() -match '^v(\d+)\.(\d+)\.(\d+)' -and [int]$Matches[1] -ge 22) {
                $node = $candidate
                $nodeVersion = $version
                break
            }
        } catch { continue }
    }
    if (-not $node) { Show-Prerequisite 'Standalone Node.js 22 or later' 'https://nodejs.org/en/download'; exit 2 }
    $list = Invoke-Native $codex @('plugin', 'marketplace', 'list', '--json')
    Fail-Tool $list 'Codex plugin support check'
    try { $marketplaces = $list.Output | ConvertFrom-Json } catch { throw 'Codex did not return a usable plugin list. Update Codex, then run this setup again.' }
    $localBase = if ($LocalDataRoot) { [IO.Path]::GetFullPath($LocalDataRoot) } else { [Environment]::GetFolderPath('LocalApplicationData') }
    if (-not $localBase) { throw 'Windows did not provide this user''s local app-data folder.' }
    $destinationRoot = [IO.Path]::GetFullPath((Join-Path $localBase 'Z Note\Codex Plugin'))
    foreach ($relative in $payload) { [void](Assert-RegularPath $localBase ('Z Note\Codex Plugin\' + $relative)) }
    $existing = @($marketplaces.marketplaces | Where-Object { $_.name -eq $marketplaceName })
    if ($existing.Count -and [IO.Path]::GetFullPath($existing[0].root).TrimEnd('\') -ine $destinationRoot.TrimEnd('\')) {
        $existingStatus = Invoke-Native $codex @('plugin', 'list', '--marketplace', $marketplaceName, '--json')
        Fail-Tool $existingStatus 'Checking the existing Z Note plugin'
        $existingPlugins = $existingStatus.Output | ConvertFrom-Json
        $existingInstalled = @($existingPlugins.installed | Where-Object { $_.pluginId -eq $pluginId -and $_.installed })
        if ($existingInstalled.Count -eq 1) {
            Write-Host 'Z Note is already installed from another location; the existing installation was kept.' -ForegroundColor Cyan
            Write-Host "Location: $($existing[0].root)"
            Write-Host 'Use its plugin in Codex. If disabled, enable Z Note in the Plugins panel.'
            Write-Host 'In a new chat, ask: Show my Z Note connection code.'
            Write-Host 'Paste that code in Z Note > AI connection and choose notebook/list access.'
            if ($CheckOnly) { [pscustomobject]@{ Ready = $false; Status = 'ExistingInstallationKept'; Installed = $true; CheckOnly = $true; PluginId = $pluginId; ExistingLocation = $existing[0].root } | ConvertTo-Json }
            exit 0
        }
        Write-Host "A Z Note marketplace is already registered at: $($existing[0].root)"
        Write-Host 'Its registration was kept. Install Z Note from that marketplace in Codex, or remove only'
        Write-Host 'that unused Z Note marketplace in Codex and run this installer again.'
        Write-Host 'No plugin configuration or notebook files were changed.'
        if ($CheckOnly) { [pscustomobject]@{ Ready = $false; Status = 'ExistingMarketplaceKept'; Installed = $false; CheckOnly = $true; PluginId = $pluginId; ExistingLocation = $existing[0].root } | ConvertTo-Json }
        exit 3
    }
    if (Test-Path -LiteralPath $destinationRoot) {
        $allowed = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        foreach ($relative in $payload) { [void]$allowed.Add($relative) }
        foreach ($item in @(Get-ChildItem -LiteralPath $destinationRoot -Recurse -File -Force)) {
            $relative = $item.FullName.Substring($destinationRoot.Length + 1).Replace('\', '/')
            if (-not $allowed.Contains($relative)) { throw "The existing setup folder contains an unrecognized file ($relative). It was not removed or overwritten." }
        }
    }
    Write-Host ''
    Write-Host 'Install Z Note for Codex' -ForegroundColor Cyan
    Write-Host "Plugin version: $($manifest.version)"
    Write-Host "Codex: $codex"
    Write-Host "Node.js: $($nodeVersion.Output.Trim())"
    Write-Host "Local installation: $destinationRoot"
    Write-Host 'This optional helper lets Codex search notes and update tasks only after you'
    Write-Host 'connect Z Note and choose notebook/list access. No notes are uploaded by setup.'
    Write-Host 'Your notebook folder and other Codex plugins are not changed.'
    if ($CheckOnly) {
        [pscustomobject]@{ Ready = $true; CheckOnly = $true; PluginId = $pluginId; Files = $payload.Count; Destination = $destinationRoot; Node = $node; Codex = $codex } | ConvertTo-Json
        exit 0
    }
    if (-not $AcceptInstall -and (Read-Host 'Install this local plugin in Codex now? [y/N]') -notmatch '^(y|yes)$') {
        Write-Host 'Cancelled. Nothing was installed.'; exit 0
    }
    # Stage and verify every source byte before installing. No wildcards or notebook scans.
    foreach ($relative in $payload) {
        $destination = Assert-RegularPath $localBase ('Z Note\Codex Plugin\' + $relative)
        [void][IO.Directory]::CreateDirectory((Split-Path -Parent $destination))
        [IO.File]::Copy($sourceFiles[$relative], $destination, $true)
        if ((Get-Hash $sourceFiles[$relative]) -ne (Get-Hash $destination)) { throw "Copied plugin file did not verify: $relative" }
    }
    # Resolve Node for the Codex GUI too, even when its PATH differs from this console.
    # Only the per-PC installed copy receives the machine-specific path.
    $mcp.mcpServers.'z-note'.command = $node
    [IO.File]::WriteAllText((Join-Path $destinationRoot ($pluginRelative + 'mcp.json')), ($mcp | ConvertTo-Json -Depth 12) + "`n", $utf8)
    $addMarketplace = Invoke-Native $codex @('plugin', 'marketplace', 'add', $destinationRoot, '--json')
    Fail-Tool $addMarketplace 'Registering the Z Note marketplace'
    $addPlugin = Invoke-Native $codex @('plugin', 'add', $pluginId, '--json')
    Fail-Tool $addPlugin 'Installing the Z Note plugin'
    $verify = Invoke-Native $codex @('plugin', 'list', '--marketplace', $marketplaceName, '--json')
    Fail-Tool $verify 'Verifying the installed plugin'
    $installed = $verify.Output | ConvertFrom-Json
    $match = @($installed.installed | Where-Object { $_.pluginId -eq $pluginId -and $_.installed -and $_.enabled })
    if ($match.Count -ne 1) { throw 'Codex did not confirm that Z Note is installed and enabled. Open Plugins in Codex to check its status.' }
    Write-Host ''
    Write-Host 'Z Note plugin installed and enabled.' -ForegroundColor Green
    Write-Host '1. Restart Codex, or start a new chat and select the Z Note plugin.'
    Write-Host '2. Ask: Show my Z Note connection code.'
    Write-Host '3. In Z Note, open AI connection. Paste the code, select allowed notebooks'
    Write-Host '   and editable task lists, then click Connect / apply access.'
    Write-Host 'Keep Z Note open. Nothing is recorded automatically.'
    Write-Host 'Try: Record the work we finished. Ask which notebook and to-do list to use.'
    Write-Host 'ChatGPT web needs a separate secure connection; this installs the local Codex plugin.'
    exit 0
} catch {
    Write-Verbose $_.ScriptStackTrace
    Write-Host ''
    Write-Host ('Setup stopped: ' + $_.Exception.Message) -ForegroundColor Red
    Write-Host 'Your notes and source-folder settings were not changed.'
    exit 1
}

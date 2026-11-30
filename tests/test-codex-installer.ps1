# Real PowerShell installer with harmless executable stubs; no host Codex settings touched.
param()
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$projectRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$fixtureBase = Join-Path $projectRoot '.public-release\codex-installer-tests'
$fixtureRoot = Join-Path $fixtureBase ([Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($fixtureRoot)
$portable = Join-Path $fixtureRoot ("Extracted user's notes & work! " + [char]0x661F + '\Z Note')
$payloadRoot = Join-Path $portable 'app\codex'
$sourceMarketplace = Join-Path $projectRoot '.public-release\z-note-local'
$localData = Join-Path $fixtureRoot "Local user's data & settings"
$log = Join-Path $fixtureRoot 'mock-codex.jsonl'
$source = Join-Path $fixtureRoot 'MockRuntime.cs'
$exe = Join-Path $fixtureRoot "Mock user's runtime & tool!.exe"
$powershell = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$assertions = 0
function Check([bool]$Condition, [string]$Message) { $script:assertions++; if (-not $Condition) { throw "Assertion failed: $Message" } }
function Invoke-Installer([string[]]$Options = @(), [switch]$DiscoverNode) {
    $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $payloadRoot 'install.ps1'), '-CodexPath', $exe, '-LocalDataRoot', $localData)
    if (-not $DiscoverNode) { $arguments += @('-NodePath', $exe) }
    $output = @(& $powershell @arguments @Options 2>&1)
    [pscustomobject]@{ Code = $LASTEXITCODE; Output = ($output -join "`n") }
}
function Read-Calls {
    if (-not (Test-Path -LiteralPath $log)) { return @() }
    return @(Get-Content -LiteralPath $log | ForEach-Object {
        # Windows PowerShell 5 emits JSON arrays as a single pipeline object.
        # Assign before casting so both PowerShell versions produce string[].
        $parsedArgs = ConvertFrom-Json -InputObject $_
        [pscustomobject]@{ Args = [string[]]$parsedArgs }
    })
}
$oldEnvironment = @{}
foreach ($name in @('ZNOTE_MOCK_LOG', 'ZNOTE_MOCK_NODE_VERSION', 'ZNOTE_MOCK_FAIL', 'ZNOTE_MOCK_EXISTING_ROOT', 'ZNOTE_MOCK_PLUGIN_DISABLED', 'PATH')) {
    $oldEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
try {
    $files = @('.agents/plugins/marketplace.json', 'plugins/z-note-mcp/plugin.json', 'plugins/z-note-mcp/mcp.json',
        'plugins/z-note-mcp/README.md', 'plugins/z-note-mcp/LICENSE', 'plugins/z-note-mcp/assets/icon.png',
        'plugins/z-note-mcp/skills/z-note/SKILL.md', 'plugins/z-note-mcp/dist/server.mjs', 'plugins/z-note-mcp/dist/THIRD_PARTY_NOTICES.txt')
    foreach ($relative in $files) {
        $destination = Join-Path $payloadRoot $relative
        [void][IO.Directory]::CreateDirectory((Split-Path -Parent $destination))
        Copy-Item -LiteralPath (Join-Path $sourceMarketplace $relative) -Destination $destination
    }
    Copy-Item -LiteralPath (Join-Path $projectRoot 'app\codex\install.ps1') -Destination (Join-Path $payloadRoot 'install.ps1')
    Copy-Item -LiteralPath (Join-Path $projectRoot 'Install Z Note for Codex.cmd') -Destination (Join-Path $portable 'Install Z Note for Codex.cmd')
    @'
using System;
using System.IO;
using System.Web.Script.Serialization;
class MockRuntime {
    static int Main(string[] args) {
        var json = new JavaScriptSerializer();
        File.AppendAllText(Environment.GetEnvironmentVariable("ZNOTE_MOCK_LOG"), json.Serialize(args) + Environment.NewLine);
        if (args.Length == 1 && args[0] == "--version") {
            bool old = System.Reflection.Assembly.GetExecutingAssembly().Location.IndexOf("old-node", StringComparison.OrdinalIgnoreCase) >= 0;
            Console.WriteLine(Environment.GetEnvironmentVariable("ZNOTE_MOCK_NODE_VERSION") ?? (old ? "v20.0.0" : "v24.1.0")); return 0;
        }
        if (args.Length >= 3 && args[0] == "plugin" && args[1] == "marketplace" && args[2] == "list") {
            var other = Environment.GetEnvironmentVariable("ZNOTE_MOCK_EXISTING_ROOT");
            Console.WriteLine(other == null ? "{\"marketplaces\":[]}" : "{\"marketplaces\":[{\"name\":\"z-note-local\",\"root\":" + json.Serialize(other) + "}]}"); return 0;
        }
        if (Environment.GetEnvironmentVariable("ZNOTE_MOCK_FAIL") == "add" && args.Length >= 2 && args[0] == "plugin" && args[1] == "add") { Console.Error.WriteLine("Synthetic install failure"); return 8; }
        if (args.Length >= 2 && args[0] == "plugin" && args[1] == "list") {
            Console.WriteLine("{\"installed\":[{\"pluginId\":\"z-note-mcp@z-note-local\",\"installed\":true,\"enabled\":" + (Environment.GetEnvironmentVariable("ZNOTE_MOCK_PLUGIN_DISABLED") == "1" ? "false" : "true") + "}]}"); return 0;
        }
        Console.WriteLine("{}"); return 0;
    }
}
'@ | Set-Content -LiteralPath $source -Encoding UTF8
    & $compiler /nologo /target:exe "/out:$exe" /reference:System.Web.Extensions.dll $source
    if ($LASTEXITCODE -ne 0) { throw 'Mock runtime compilation failed.' }
    $env:ZNOTE_MOCK_LOG = $log
    Remove-Item Env:ZNOTE_MOCK_NODE_VERSION, Env:ZNOTE_MOCK_FAIL, Env:ZNOTE_MOCK_EXISTING_ROOT, Env:ZNOTE_MOCK_PLUGIN_DISABLED -ErrorAction SilentlyContinue

    $plan = Invoke-Installer @('-CheckOnly')
    Check ($plan.Code -eq 0) ('Relocated CheckOnly passes: ' + $plan.Output)
    Check (-not (Test-Path -LiteralPath $localData)) 'CheckOnly writes no LocalAppData files'
    $calls = @(Read-Calls)
    Check ($calls.Count -eq 2) 'CheckOnly executes only node version and marketplace listing'
    Check (($calls[1].Args -join '|') -eq 'plugin|marketplace|list|--json') 'CheckOnly has no install command'

    [void][IO.Directory]::CreateDirectory($localData)
    $sentinel = Join-Path $localData 'existing-config.toml'
    [IO.File]::WriteAllText($sentinel, 'preserve unrelated settings')
    $install = Invoke-Installer @('-AcceptInstall')
    Check ($install.Code -eq 0) ('Mock install succeeds: ' + $install.Output)
    Check ($install.Output.Contains('installed and enabled')) 'Installation is verified before success'
    $destinationRoot = Join-Path $localData 'Z Note\Codex Plugin'
    Check (@(Get-ChildItem -LiteralPath $destinationRoot -Recurse -File -Force).Count -eq 9) 'Only nine allowlisted plugin files are installed'
    Check ([IO.File]::ReadAllText($sentinel) -eq 'preserve unrelated settings') 'Unrelated settings remain intact'
    $installedMcp = Get-Content -LiteralPath (Join-Path $destinationRoot 'plugins\z-note-mcp\mcp.json') -Raw | ConvertFrom-Json
    Check ($installedMcp.mcpServers.'z-note'.command -eq $exe) 'Installed MCP uses detected Node path without shell interpolation'
    $portableMcp = Get-Content -LiteralPath (Join-Path $payloadRoot 'plugins\z-note-mcp\mcp.json') -Raw | ConvertFrom-Json
    Check ($portableMcp.mcpServers.'z-note'.command -eq 'node') 'Portable source remains machine-independent'
    $calls = @(Read-Calls)
    $register = @($calls | Where-Object { $_.Args.Count -gt 2 -and $_.Args[0] -eq 'plugin' -and $_.Args[1] -eq 'marketplace' -and $_.Args[2] -eq 'add' })
    Check ($register.Count -eq 1) 'Only the intended marketplace is registered'
    Check ($register[0].Args.Count -eq 5 -and $register[0].Args[3] -eq $destinationRoot) 'Spaces, apostrophe, ampersand and bang survive as one argument'

    $env:ZNOTE_MOCK_EXISTING_ROOT = (Join-Path $fixtureRoot 'Existing other source')
    $beforeCalls = @(Read-Calls).Count
    $conflict = Invoke-Installer @('-AcceptInstall')
    Check ($conflict.Code -eq 0) 'Existing installed plugin elsewhere remains usable'
    Check ($conflict.Output.Contains('existing installation was kept')) 'Existing source is explained without a setup failure'
    Check ((@(Read-Calls).Count - $beforeCalls) -eq 3) 'Only read-only checks on source conflict'
    Remove-Item Env:ZNOTE_MOCK_EXISTING_ROOT

    $env:ZNOTE_MOCK_NODE_VERSION = 'v20.0.0'
    $oldNode = Invoke-Installer @('-CheckOnly')
    Check ($oldNode.Code -eq 2) 'Old Node reports missing prerequisite'
    Check ($oldNode.Output.Contains('https://nodejs.org/en/download')) 'Official download guidance is shown'
    Remove-Item Env:ZNOTE_MOCK_NODE_VERSION

    $oldNodeDir = Join-Path $fixtureRoot 'old-node'
    $newNodeDir = Join-Path $fixtureRoot 'standalone-node'
    foreach ($directory in @($oldNodeDir, $newNodeDir)) {
        [void][IO.Directory]::CreateDirectory($directory)
        Copy-Item -LiteralPath $exe -Destination (Join-Path $directory 'node.exe')
    }
    $env:PATH = $oldNodeDir + ';' + $newNodeDir + ';' + $oldEnvironment['PATH']
    $fallback = Invoke-Installer -Options @('-CheckOnly') -DiscoverNode
    Check ($fallback.Code -eq 0 -and $fallback.Output.Contains('standalone-node')) 'Old PATH Node is skipped for a suitable standalone Node'
    $env:PATH = $oldEnvironment['PATH']

    $appxDir = Join-Path $fixtureRoot 'WindowsApps\VersionedRuntime'
    [void][IO.Directory]::CreateDirectory($appxDir)
    $appxNode = Join-Path $appxDir 'node.exe'
    Copy-Item -LiteralPath $exe -Destination $appxNode
    $appxLocalData = Join-Path $fixtureRoot 'Never-created appx data'
    $beforeCalls = @(Read-Calls).Count
    $appxOutput = @(& $powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $payloadRoot 'install.ps1') -CodexPath $exe -NodePath $appxNode -LocalDataRoot $appxLocalData -CheckOnly 2>&1) -join "`n"
    Check ($LASTEXITCODE -eq 1 -and $appxOutput.Contains('standalone Node.js')) 'Versioned bundled Node is rejected with stable-runtime guidance'
    Check (-not (Test-Path -LiteralPath $appxLocalData)) 'Rejected bundled runtime creates no local installation'
    Check (@(Read-Calls).Count -eq $beforeCalls) 'Rejected bundled runtime invokes no Codex configuration command'

    $env:ZNOTE_MOCK_FAIL = 'add'
    $failed = Invoke-Installer @('-AcceptInstall')
    Check ($failed.Code -eq 1) 'Codex install errors fail setup'
    Check (-not $failed.Output.Contains('installed and enabled')) 'Install failure never reports success'
    Remove-Item Env:ZNOTE_MOCK_FAIL

    $env:ZNOTE_MOCK_PLUGIN_DISABLED = '1'
    $disabled = Invoke-Installer @('-AcceptInstall')
    Check ($disabled.Code -eq 1) 'Disabled plugin is not reported usable'
    Remove-Item Env:ZNOTE_MOCK_PLUGIN_DISABLED

    [IO.File]::WriteAllText((Join-Path $destinationRoot 'unrelated.txt'), 'must not delete')
    $extra = Invoke-Installer @('-AcceptInstall')
    Check ($extra.Code -eq 1 -and $extra.Output.Contains('unrecognized file')) 'Unexpected destination files stop setup'
    Check ([IO.File]::ReadAllText((Join-Path $destinationRoot 'unrelated.txt')) -eq 'must not delete') 'Unexpected file is preserved'

    $serverPath = Join-Path $payloadRoot 'plugins\z-note-mcp\dist\server.mjs'
    $serverBytes = [IO.File]::ReadAllBytes($serverPath)
    Remove-Item -LiteralPath $serverPath
    $incomplete = Invoke-Installer @('-CheckOnly')
    Check ($incomplete.Code -eq 1 -and $incomplete.Output.Contains('package is incomplete')) 'Missing payload is rejected before setup'
    [IO.File]::WriteAllBytes($serverPath, $serverBytes)

    $catalogPath = Join-Path $payloadRoot '.agents\plugins\marketplace.json'
    $catalog = Get-Content -LiteralPath $catalogPath -Raw | ConvertFrom-Json
    $catalog.name = 'not-the-reviewed-marketplace'
    [IO.File]::WriteAllText($catalogPath, ($catalog | ConvertTo-Json -Depth 9))
    $badManifest = Invoke-Installer @('-CheckOnly')
    Check ($badManifest.Code -eq 1 -and $badManifest.Output.Contains('Unexpected plugin marketplace')) 'Unexpected marketplace identity rejected'

    [pscustomobject]@{ Passed = $assertions; Fixture = $fixtureRoot; RealCodexConfigurationChanged = $false } | ConvertTo-Json
} finally {
    foreach ($name in $oldEnvironment.Keys) { [Environment]::SetEnvironmentVariable($name, $oldEnvironment[$name], 'Process') }
    # Retain this bounded workspace fixture as diagnostic evidence. No recursive deletion.
}

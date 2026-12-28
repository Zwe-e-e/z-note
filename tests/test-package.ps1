# Read-only checks of the full portable ZIP and the canonical updater ZIP.
# v2.6.3+ includes the launcher in both; old migration releases used 37 files.
param([string]$NativeHostPath, [switch]$Preview, [switch]$WithCodex)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.IO.Compression.FileSystem
$projectRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$version = [IO.File]::ReadAllText((Join-Path $projectRoot 'VERSION.txt')).Trim()
$previewVersion = $Preview -and $version -cmatch '^\d+\.\d+\.\d+-preview\.[1-9]\d*$'
if (!$previewVersion -and $version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid VERSION.txt.' }
$outputDirectory = Join-Path $projectRoot $(if ($Preview) { '.public-release/codex-preview' } else { 'downloads' })

[string[]]$legacyFiles = @(
    'VERSION.txt', 'CHANGELOG.md', 'Z Note.html', 'Open Z Note.cmd', 'START HERE.txt',
    'app/css/board.css', 'app/css/note.css', 'app/css/shell.css', 'app/css/snip.css', 'app/css/theme.css', 'app/css/todo.css',
    'app/img/icon.ico', 'app/img/icon.png', 'app/js/awake-native.js', 'app/js/awake.js', 'app/js/board.js', 'app/js/db.js',
    'app/js/home.js', 'app/js/icons.js', 'app/js/main.js', 'app/js/note.js', 'app/js/search.js', 'app/js/settings.js',
    'app/js/setup.js', 'app/js/shell.js', 'app/js/snip.js', 'app/js/source-folder.js', 'app/js/store.js', 'app/js/sync.js',
    'app/js/templates.js', 'app/js/todo.js', 'app/js/ui.js', 'app/js/updates.js', 'app/js/update-native.js', 'app/js/util.js',
    'app/js/version.js', 'app/native/ZNoteHost.exe'
)

[string[]]$codexFiles = @(
    'Install Z Note for Codex.cmd', 'app/codex/install.ps1',
    'app/codex/.agents/plugins/marketplace.json',
    'app/codex/plugins/z-note-mcp/plugin.json', 'app/codex/plugins/z-note-mcp/mcp.json',
    'app/codex/plugins/z-note-mcp/README.md', 'app/codex/plugins/z-note-mcp/LICENSE',
    'app/codex/plugins/z-note-mcp/assets/icon.png', 'app/codex/plugins/z-note-mcp/skills/z-note/SKILL.md',
    'app/codex/plugins/z-note-mcp/dist/server.mjs', 'app/codex/plugins/z-note-mcp/dist/THIRD_PARTY_NOTICES.txt'
)

# Verify generated package contents independently of the packager's ZIP loop.
# Preview builds must derive version.js without changing the checked-in file.
$utf8 = [Text.UTF8Encoding]::new($false)
$generated = @{
    'app/js/version.js' = $utf8.GetBytes("/* Generated from VERSION.txt by scripts/package-portable.ps1. */`nwindow.ZN.version = '$version';`n")
}
$aiFiles = @('app/js/ai-commands.js', 'app/js/ai.js')
$aiCount = @($aiFiles | Where-Object { [IO.File]::Exists((Join-Path $projectRoot $_)) }).Count
if ($aiCount -gt 0 -and $aiCount -ne 2) { throw 'Incomplete AI source modules.' }
$bundleFiles = @('app/js/google-drive.js','app/js/drive-native.js')
if ($aiCount -eq 2) { $bundleFiles += $aiFiles }
if ($bundleFiles.Count -gt 0) {
    $html = [IO.File]::ReadAllText((Join-Path $projectRoot 'Z Note.html'))
    foreach ($relative in $bundleFiles) {
        $tag = '<script\s+src=["'']' + [regex]::Escape($relative) + '["'']\s*></script>\s*'
        if ([regex]::Matches($html, $tag).Count -ne 1) { throw "Expected one source script tag: $relative" }
        $html = [regex]::Replace($html, $tag, '')
    }
    $generated['Z Note.html'] = $utf8.GetBytes($html)
    $bundle = [Text.StringBuilder]::new()
    foreach ($relative in ($bundleFiles + @('app/js/main.js'))) {
        if ($bundle.Length -gt 0) { [void]$bundle.Append("`n") }
        [void]$bundle.Append("/* Portable bundle: $relative */`n")
        [void]$bundle.Append([IO.File]::ReadAllText((Join-Path $projectRoot $relative)))
        [void]$bundle.Append("`n;`n")
    }
    $generated['app/js/main.js'] = $utf8.GetBytes($bundle.ToString())
}

function StreamHash([IO.Stream]$stream) {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
    finally { $algorithm.Dispose() }
}

function CheckArchive([string]$archivePath, [string[]]$expectedFiles, [bool]$hasLauncher) {
    $expected = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($relative in $expectedFiles) { if (-not $expected.Add('Z Note/' + $relative)) { throw "Repeated expected path: $relative" } }
    $archive = [IO.Compression.ZipFile]::OpenRead($archivePath)
    try {
        if ($archive.Entries.Count -ne $expected.Count) { throw "Unexpected entry count in $archivePath" }
        $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        foreach ($entry in $archive.Entries) {
            if (-not $expected.Contains($entry.FullName) -or -not $seen.Add($entry.FullName)) {
                throw "Unexpected or duplicate ZIP entry: $($entry.FullName)"
            }
            if (($entry.ExternalAttributes -shr 16 -band 0xF000) -eq 0xA000) { throw 'A ZIP entry is a symbolic link.' }
            $relative = $entry.FullName.Substring(7)
            $sourcePath = Join-Path $projectRoot $relative
            if ($relative -eq 'app/native/ZNoteHost.exe' -and $NativeHostPath) { $sourcePath = [IO.Path]::GetFullPath($NativeHostPath) }
            $sourceStream = if ($generated.ContainsKey($relative)) { [IO.MemoryStream]::new([byte[]]$generated[$relative], $false) } else { [IO.File]::OpenRead($sourcePath) }
            $archiveStream = $entry.Open()
            try {
                if ($entry.Length -ne $sourceStream.Length -or (StreamHash $archiveStream) -ne (StreamHash $sourceStream)) {
                    throw "Packaged bytes do not match reviewed source: $relative"
                }
            } finally { $archiveStream.Dispose(); $sourceStream.Dispose() }
        }
        foreach ($expectedName in $expected) { if (-not $seen.Contains($expectedName)) { throw "Missing ZIP entry: $expectedName" } }
        if (($null -ne $archive.GetEntry('Z Note/Z Note.exe')) -ne $hasLauncher) { throw 'Incorrect icon launcher inclusion.' }
        $versionReader = [IO.StreamReader]::new($archive.GetEntry('Z Note/VERSION.txt').Open())
        try { if ($versionReader.ReadToEnd().Trim() -ne $version) { throw 'ZIP version does not match VERSION.txt.' } }
        finally { $versionReader.Dispose() }
        $scriptReader = [IO.StreamReader]::new($archive.GetEntry('Z Note/app/js/version.js').Open())
        try { if (-not $scriptReader.ReadToEnd().Contains("window.ZN.version = '$version';")) { throw 'ZIP app version does not match VERSION.txt.' } }
        finally { $scriptReader.Dispose() }
        [pscustomobject]@{ Archive = [IO.Path]::GetFileName($archivePath); Version = $version; Files = $seen.Count; IconLauncher = $hasLauncher; Verified = $true }
    } finally { $archive.Dispose() }
}

$fullFiles = $legacyFiles + @('Z Note.exe')
if ($WithCodex) { $fullFiles += $codexFiles }
$fullPath = Join-Path $outputDirectory 'Z-Note-Portable.zip'
$updatePath = Join-Path $outputDirectory ('Z-Note-v' + $version + '-Portable.zip')
CheckArchive $fullPath $fullFiles $true
if ($previewVersion) { return } # A preview never has a stable updater ZIP.
$includesUpdatedLauncher = [version]$version -ge [version]'2.6.3'
$updaterFiles = if ($includesUpdatedLauncher) { $legacyFiles + @('Z Note.exe') } else { $legacyFiles }
CheckArchive $updatePath $updaterFiles $includesUpdatedLauncher
if ($includesUpdatedLauncher) {
    if ($WithCodex) {
        # Only optional installer payload differs. Every runtime byte remains
        # identical, and old installed native helpers see their exact 38 files.
        $fullArchive = [IO.Compression.ZipFile]::OpenRead($fullPath)
        $updateArchive = [IO.Compression.ZipFile]::OpenRead($updatePath)
        try {
            foreach ($relative in $updaterFiles) {
                $fullStream = $fullArchive.GetEntry('Z Note/' + $relative).Open()
                $updateStream = $updateArchive.GetEntry('Z Note/' + $relative).Open()
                try { if ((StreamHash $fullStream) -ne (StreamHash $updateStream)) { throw "Full and updater runtime differ: $relative" } }
                finally { $fullStream.Dispose(); $updateStream.Dispose() }
            }
        } finally { $fullArchive.Dispose(); $updateArchive.Dispose() }
    } else {
        $fullHash = (Get-FileHash -LiteralPath $fullPath -Algorithm SHA256).Hash
        $updateHash = (Get-FileHash -LiteralPath $updatePath -Algorithm SHA256).Hash
        if ($fullHash -ne $updateHash) { throw 'The full download and updater ZIP must contain identical application bytes.' }
    }
}

# Exercise the actual published Windows updater against a new package without
# installing it, starting a helper, or reading any live notebook or settings.
param([switch]$Preview, [string]$PublishedArchivePath)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.Web.Extensions
$projectRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$version = [IO.File]::ReadAllText((Join-Path $projectRoot 'VERSION.txt')).Trim()
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid VERSION.txt.' }
$outputDirectory = Join-Path $projectRoot $(if ($Preview) { '.public-release/codex-preview' } else { 'downloads' })
if (-not $PublishedArchivePath) { $PublishedArchivePath = Join-Path $projectRoot 'downloads/Z-Note-v2.6.3-Portable.zip' }
$updatePath = Join-Path $outputDirectory ('Z-Note-v' + $version + '-Portable.zip')
$fullPath = Join-Path $outputDirectory 'Z-Note-Portable.zip'

# Load the helper bytes from the already published package: this proves old
# installed validation behavior rather than compiling the current source.
$published = [IO.Compression.ZipFile]::OpenRead([IO.Path]::GetFullPath($PublishedArchivePath))
try {
    $hostEntry = $published.GetEntry('Z Note/app/native/ZNoteHost.exe')
    if ($null -eq $hostEntry) { throw 'Published package has no native host.' }
    $memory = [IO.MemoryStream]::new()
    $hostStream = $hostEntry.Open()
    try { $hostStream.CopyTo($memory); $assembly = [Reflection.Assembly]::Load($memory.ToArray()) }
    finally { $hostStream.Dispose(); $memory.Dispose() }
} finally { $published.Dispose() }
$type = $assembly.GetType('ZNote.NativeHost.UpdatePackage', $true)
$extract = $type.GetMethod('Extract', [Reflection.BindingFlags]'Static,NonPublic')
if ($null -eq $extract) { throw 'Published updater has no expected Extract validator.' }

$fixtureParent = [IO.Path]::GetFullPath((Join-Path $projectRoot '.public-release'))
[void][IO.Directory]::CreateDirectory($fixtureParent)
if ((Get-Item -LiteralPath $fixtureParent -Force).LinkType) { throw 'Test fixture parent must not be a link.' }
$fixtureName = 'package-compatibility-' + [Guid]::NewGuid().ToString('N')
$fixtureRoot = [IO.Path]::GetFullPath((Join-Path $fixtureParent $fixtureName))
if (Test-Path -LiteralPath $fixtureRoot) { throw 'Generated test fixture already exists.' }
[void][IO.Directory]::CreateDirectory($fixtureRoot)
try {
    $stage = Join-Path $fixtureRoot 'core'
    [void][IO.Directory]::CreateDirectory($stage)
    $files = $extract.Invoke($null, [object[]]@([string]$updatePath, [string]$stage, [string]$version))
    if ($files.Count -ne 38 -or $files[$files.Count - 1] -ne 'VERSION.txt') { throw 'Published updater did not validate all 38 runtime files with version marker last.' }
    if (-not $files.Contains('Z Note.exe') -or $files.Contains('app/js/ai.js') -or $files.Contains('app/codex/install.ps1')) {
        throw 'The updater received an unexpected runtime file set.'
    }
    $main = [IO.File]::ReadAllText((Join-Path $stage 'app/js/main.js'))
    if ([IO.File]::Exists((Join-Path $projectRoot 'app/js/ai.js')) -and
        (-not $main.Contains('/* Portable bundle: app/js/ai-commands.js */') -or
         -not $main.Contains('/* Portable bundle: app/js/ai.js */') -or
         -not $main.Contains('/* Portable bundle: app/js/main.js */'))) { throw 'AI modules were not carried through old updater validation.' }

    $full = [IO.Compression.ZipFile]::OpenRead($fullPath)
    try { $fullCount = $full.Entries.Count; $hasInstaller = $null -ne $full.GetEntry('Z Note/Install Z Note for Codex.cmd') }
    finally { $full.Dispose() }
    $fullRejected = $false
    if ($hasInstaller) {
        $fullStage = Join-Path $fixtureRoot 'full'
        [void][IO.Directory]::CreateDirectory($fullStage)
        try { [void]$extract.Invoke($null, [object[]]@([string]$fullPath, [string]$fullStage, [string]$version)) }
        catch {
            $cause = $_.Exception
            while ($null -ne $cause -and $cause -isnot [IO.InvalidDataException]) { $cause = $cause.InnerException }
            if ($null -eq $cause) { throw }
            $fullRejected = $true
        }
        if (-not $fullRejected) { throw 'Old updater unexpectedly accepted an expanded full package.' }
    }
    [pscustomobject]@{
        PublishedHelperArchive = [IO.Path]::GetFullPath($PublishedArchivePath)
        UpdateFilesValidated = $files.Count
        FullPortableFiles = $fullCount
        FullInstallerPackageRejectedByOldUpdater = $fullRejected
        Verified = $true
    }
} finally {
    $cleanupRoot = [IO.Path]::GetFullPath($fixtureRoot)
    if ([IO.Path]::GetDirectoryName($cleanupRoot) -ne $fixtureParent -or [IO.Path]::GetFileName($cleanupRoot) -ne $fixtureName) { throw 'Cleanup escaped generated fixture directory.' }
    if (Test-Path -LiteralPath $cleanupRoot) {
        if ((Get-Item -LiteralPath $cleanupRoot -Force).LinkType) { throw 'Test cleanup refused a link.' }
        Remove-Item -LiteralPath $cleanupRoot -Recurse -Force
    }
}

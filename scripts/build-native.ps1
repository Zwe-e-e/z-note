# Uses the compiler already installed with Windows/.NET Framework; no downloads.
param([string]$OutputPath, [string]$GoogleClientId)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$projectRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$compilerPaths = @(
    (Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
    (Join-Path $env:WINDIR 'Microsoft.NET/Framework/v4.0.30319/csc.exe')
)
$compiler = $compilerPaths | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $compiler) { throw 'The Windows .NET Framework 4 compiler was not found.' }
$source = Join-Path $projectRoot 'app/native/ZNoteHost.cs'
$updaterSource = Join-Path $projectRoot 'app/native/ZNoteUpdate.cs'
$driveSources = 'ZNoteDrive.cs','ZNoteDriveAccount.cs','ZNoteDriveFolder.cs','ZNoteDriveNotebook.cs' | ForEach-Object { Join-Path $projectRoot "app/native/$_" }
$output = if ($OutputPath) { [IO.Path]::GetFullPath($OutputPath) } else { Join-Path $projectRoot 'app/native/ZNoteHost.exe' }
[IO.Directory]::CreateDirectory((Split-Path -Parent $output)) | Out-Null
$icon = Join-Path $projectRoot 'app/img/icon.ico'
# Only the public OAuth desktop application ID can be embedded. The compiler
# takes a temporary text resource, never a downloaded client configuration.
$resources = @()
$resourcePath = $null
try {
    if ($GoogleClientId) {
        if ($GoogleClientId -cnotmatch '\A[0-9]{1,30}-[A-Za-z0-9_-]{1,200}\.apps\.googleusercontent\.com\z') {
            throw 'GoogleClientId must be a public Google Desktop app client ID.'
        }
        $resourcePath = [IO.Path]::GetTempFileName()
        [IO.File]::WriteAllText($resourcePath, $GoogleClientId, [Text.Encoding]::ASCII)
        $resources = @("/resource:$resourcePath,ZNote.GoogleClientId,private")
    }
    & $compiler /nologo /target:winexe /platform:anycpu /optimize+ /checked+ /warn:4 /warnaserror+ "/out:$output" "/win32icon:$icon" /reference:System.dll /reference:System.Core.dll /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll /reference:System.Security.dll @resources $source $updaterSource @driveSources
    if ($LASTEXITCODE -ne 0) { throw 'The Z Note native host build failed.' }
} finally {
    if ($resourcePath) { Remove-Item -LiteralPath $resourcePath -Force }
}
Get-Item -LiteralPath $output | Select-Object FullName, Length

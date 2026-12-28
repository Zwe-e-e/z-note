# Offline only. Compile the real folder protocol and reply parser with a stub
# account. Neither the Windows host nor the OAuth implementation is loaded.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$native = Join-Path (Split-Path -Parent $PSScriptRoot) 'app/native'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) { $compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework/v4.0.30319/csc.exe' }
$sources = @(
    (Join-Path $native 'ZNoteDriveFolder.cs'),
    (Join-Path $native 'ZNoteDriveNotebook.cs'),
    (Join-Path $native 'ZNoteDrive.cs'),
    (Join-Path $native 'ZNoteUpdate.cs'),
    (Join-Path $PSScriptRoot 'NativeDriveFolderTests.cs')
)
$testExe = Join-Path ([IO.Path]::GetTempPath()) ('ZNoteDriveFolderTests-' + [Guid]::NewGuid().ToString('N') + '.exe')
if (Test-Path -LiteralPath $testExe) { throw 'The generated Drive test path already exists.' }
try {
    & $compiler /nologo /target:exe /langversion:5 /checked+ /warn:4 /warnaserror+ "/out:$testExe" /reference:System.dll /reference:System.Core.dll /reference:System.Web.Extensions.dll /reference:System.Windows.Forms.dll /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll @sources
    if ($LASTEXITCODE -ne 0) { throw 'Native Drive test compilation failed.' }
    & $testExe
    if ($LASTEXITCODE -ne 0) { throw 'Native Drive folder tests failed.' }
} finally {
    if (Test-Path -LiteralPath $testExe -PathType Leaf) { Remove-Item -LiteralPath $testExe -Force }
}

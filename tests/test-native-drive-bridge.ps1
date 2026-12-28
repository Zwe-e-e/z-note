# Node 24 and .NET Framework. Uses loopback only, with no real Google account.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$native = Join-Path (Split-Path -Parent $PSScriptRoot) 'app/native'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) { $compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework/v4.0.30319/csc.exe' }
$sources = @(
    (Join-Path $native 'ZNoteHost.cs'),
    (Join-Path $native 'ZNoteDrive.cs'),
    (Join-Path $native 'ZNoteUpdate.cs'),
    (Join-Path $PSScriptRoot 'NativeDriveBridge.cs')
)
$testExe = Join-Path ([IO.Path]::GetTempPath()) ('ZNoteDriveBridge-' + [Guid]::NewGuid().ToString('N') + '.exe')
if (Test-Path -LiteralPath $testExe) { throw 'Temporary test path already exists.' }
try {
    & $compiler /nologo /target:exe /main:ZNote.NativeHost.NativeDriveBridge /checked+ /warn:4 /warnaserror+ "/out:$testExe" /reference:System.dll /reference:System.Core.dll /reference:System.Web.Extensions.dll /reference:System.Windows.Forms.dll /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll @sources
    if ($LASTEXITCODE -ne 0) { throw 'Drive bridge test compilation failed.' }
    & node (Join-Path $PSScriptRoot 'drive-bridge.cjs') $testExe
    if ($LASTEXITCODE -ne 0) { throw 'Drive bridge test failed.' }
} finally {
    if (Test-Path -LiteralPath $testExe -PathType Leaf) { Remove-Item -LiteralPath $testExe }
}

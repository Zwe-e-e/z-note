# Offline synthetic client, DPAPI and OAuth protocol checks. -Loopback adds a
# single in-process TCP callback on 127.0.0.1. Neither mode opens a browser.
param([switch]$Loopback)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$native = Join-Path (Split-Path -Parent $PSScriptRoot) 'app/native'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) { $compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework/v4.0.30319/csc.exe' }
$sources = @(
    (Join-Path $native 'ZNoteDriveAccount.cs'),
    (Join-Path $PSScriptRoot 'NativeDriveAccountTests.cs')
)
$testExe = Join-Path ([IO.Path]::GetTempPath()) ('ZNoteDriveAccountTests-' + [Guid]::NewGuid().ToString('N') + '.exe')
if (Test-Path -LiteralPath $testExe) { throw 'The generated Drive test path already exists.' }
try {
    & $compiler /nologo /target:exe /langversion:5 /checked+ /warn:4 /warnaserror+ "/out:$testExe" /reference:System.dll /reference:System.Core.dll /reference:System.Web.Extensions.dll /reference:System.Security.dll @sources
    if ($LASTEXITCODE -ne 0) { throw 'Native Drive account test compilation failed.' }
    if ($Loopback) { & $testExe --loopback } else { & $testExe }
    if ($LASTEXITCODE -ne 0) { throw 'Native Drive account tests failed.' }
} finally {
    if (Test-Path -LiteralPath $testExe -PathType Leaf) { Remove-Item -LiteralPath $testExe -Force }
}

[CmdletBinding()]
param(
    [string]$ToolsDirectory = (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Temp\ZNote-Android-Tools'),
    [string]$SigningDirectory = (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Z Note Developer\AndroidSigning')
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'This signing script requires Windows DPAPI for the upload-key password.' }
$repositoryRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$androidDirectory = Join-Path $repositoryRoot 'android'
$toolsRoot = [IO.Path]::GetFullPath($ToolsDirectory)
$config = Get-Content -LiteralPath (Join-Path $toolsRoot 'tools.json') -Raw | ConvertFrom-Json
$localRoot = [IO.Path]::GetFullPath([Environment]::GetFolderPath('LocalApplicationData')).TrimEnd('\') + '\'
$signingRoot = [IO.Path]::GetFullPath($SigningDirectory).TrimEnd('\')
if (-not $signingRoot.StartsWith($localRoot, [StringComparison]::OrdinalIgnoreCase) -or $signingRoot.StartsWith($repositoryRoot, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Keep the upload signing directory in your local AppData, outside the source repository and OneDrive.'
}
$keystore = Join-Path $signingRoot 'znote-upload.p12'
$protectedPassword = Join-Path $signingRoot 'upload-password.dpapi'
$keyAlias = 'znote-upload'
$keytool = Join-Path $config.javaHome 'bin\keytool.exe'
$gradle = Join-Path $config.gradleHome 'bin\gradle.bat'
$java = Join-Path $config.javaHome 'bin\java.exe'
$javac = Join-Path $config.javaHome 'bin\javac.exe'
$androidJar = Join-Path $config.sdkRoot 'platforms\android-36\android.jar'
foreach ($required in @($keytool, $gradle, $java, $javac, $androidJar)) {
    if (-not (Test-Path -LiteralPath $required)) { throw "Missing build tool: $required" }
}
$hashProvider = [Security.Cryptography.SHA256]::Create()
try { $projectId = ([BitConverter]::ToString($hashProvider.ComputeHash([Text.Encoding]::UTF8.GetBytes($repositoryRoot)))).Replace('-', '').Substring(0, 12).ToLowerInvariant() }
finally { $hashProvider.Dispose() }
$buildDirectory = Join-Path $toolsRoot ('build-play\' + $projectId)
$projectCache = Join-Path $toolsRoot ('project-cache-play\' + $projectId)
$outputDirectory = Join-Path $repositoryRoot '.public-release\android-play'
$envNames = @('JAVA_HOME', 'ANDROID_HOME', 'GRADLE_USER_HOME', 'PATH', 'ZNOTE_UPLOAD_KEYSTORE', 'ZNOTE_UPLOAD_STORE_PASSWORD', 'ZNOTE_UPLOAD_KEY_ALIAS', 'ZNOTE_UPLOAD_KEY_PASSWORD')
$previousEnv = @{}
foreach ($name in $envNames) { $previousEnv[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
try {
    # Release builds require the original upload key. Never generate, repair or replace keys here.
    foreach ($path in @($keystore, $protectedPassword)) {
        if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw 'Original Play upload key or protected password missing. No signing material was created.' }
        if ((Get-Item -LiteralPath $path).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'The signing files must not be redirected.' }
    }
    # Refuse junctions/symlinks so a cloud folder cannot receive signing material.
    $checkDirectory = Get-Item -LiteralPath $signingRoot
    while ($checkDirectory.FullName.TrimEnd('\').Length -ge $localRoot.TrimEnd('\').Length) {
        if ($checkDirectory.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'The signing directory must not be redirected through a junction or symbolic link.' }
        $checkDirectory = $checkDirectory.Parent
        if ($null -eq $checkDirectory) { break }
    }
    $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $allowedOwners = @($owner.Value, 'S-1-5-18', 'S-1-5-32-544')
    $existingAcl = Get-Acl -LiteralPath $signingRoot
    $accessRules = @($existingAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if (-not $existingAcl.AreAccessRulesProtected -or $existingAcl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $owner.Value -or @($accessRules | Where-Object { $_.IdentityReference.Value -notin $allowedOwners }).Count -ne 0) {
        throw 'The signing directory must already be restricted to the owner, SYSTEM and administrators.'
    }
    $securePassword = (Get-Content -LiteralPath $protectedPassword -Raw).Trim() | ConvertTo-SecureString
    $passwordPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
    try { $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordPointer) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordPointer) }
    $env:JAVA_HOME = $config.javaHome
    $env:ANDROID_HOME = $config.sdkRoot
    $env:GRADLE_USER_HOME = $config.gradleUserHome
    $env:PATH = (Join-Path $config.javaHome 'bin') + ';' + (Join-Path $env:SystemRoot 'System32') + ';' + $env:SystemRoot
    $env:ZNOTE_UPLOAD_KEYSTORE = $keystore
    $env:ZNOTE_UPLOAD_STORE_PASSWORD = $password
    $env:ZNOTE_UPLOAD_KEY_ALIAS = $keyAlias
    $env:ZNOTE_UPLOAD_KEY_PASSWORD = $password
    New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null
    $publicCertificate = Join-Path $outputDirectory 'znote-upload-certificate.cer'
    & $keytool -exportcert -keystore $keystore -storepass:env ZNOTE_UPLOAD_STORE_PASSWORD -alias $keyAlias -file $publicCertificate
    if ($LASTEXITCODE -ne 0) { throw 'Could not verify the upload-key alias and export its public certificate.' }
    $expectedCertificate = 'ef7ca943612e96fca99607cec24a518cad83bcd94418eea2fcd448bd13cdc7a1'
    if ((Get-FileHash -LiteralPath $publicCertificate -Algorithm SHA256).Hash -ne $expectedCertificate) { throw 'The signing certificate differs from Play version code 2080005. Signing cancelled.' }
    $certificate = [Security.Cryptography.X509Certificates.X509Certificate2]::new($publicCertificate)
    try {
        if ($certificate.Subject -match '(?i)CN\s*=\s*Android Debug' -or $certificate.NotAfter -le [DateTime]::Now) { throw 'A debug or expired certificate cannot sign a Google Play upload.' }
    } finally { $certificate.Dispose() }
    & $gradle -p $androidDirectory --project-cache-dir $projectCache "-PznoteBuildRoot=$buildDirectory" -PznoteDistribution=google-play --offline --no-daemon --no-configuration-cache --console=plain inspectPlayBundle lintRelease
    # Do not pass signing passwords to the validation subprocesses.
    $env:ZNOTE_UPLOAD_STORE_PASSWORD = $null
    $env:ZNOTE_UPLOAD_KEY_PASSWORD = $null
    $password = $null
    if ($LASTEXITCODE -ne 0) { throw "Google Play bundle build failed (exit $LASTEXITCODE)." }
    $aab = Join-Path $buildDirectory 'app\outputs\bundle\release\app-release.aab'
    $manifestPath = Join-Path ([IO.Path]::GetDirectoryName($aab)) 'verified-manifest.xml'
    [xml]$manifest = Get-Content -LiteralPath $manifestPath -Raw
    $androidNamespace = 'http://schemas.android.com/apk/res/android'
    $package = $manifest.manifest.GetAttribute('package')
    $versionName = $manifest.manifest.GetAttribute('versionName', $androidNamespace)
    $versionCode = $manifest.manifest.GetAttribute('versionCode', $androidNamespace)
    $targetSdk = $manifest.manifest.'uses-sdk'.GetAttribute('targetSdkVersion', $androidNamespace)
    $minSdk = $manifest.manifest.'uses-sdk'.GetAttribute('minSdkVersion', $androidNamespace)
    $debuggable = $manifest.manifest.application.GetAttribute('debuggable', $androidNamespace)
    $label = $manifest.manifest.application.GetAttribute('label', $androidNamespace)
    if ($package -ne 'io.github.zweeee.znote' -or $versionName -cne '2.8.0' -or [int]$versionCode -ne 2080007 -or $label -cne 'Z Note' -or $targetSdk -ne '36' -or $minSdk -ne '26' -or $debuggable -notin @('', 'false')) {
        throw 'The signed AAB has an unexpected application identity, version, SDK level or debugging flag.'
    }
    # Force Java to verify each signed entry and match the actual upload certificate.
    $verificationDirectory = Join-Path $buildDirectory 'bundle-validation'
    New-Item -ItemType Directory -Path $verificationDirectory -Force | Out-Null
    $signatureCheck = Join-Path $verificationDirectory 'VerifyBundleSignature.java'
    $signatureSource = @'
import java.io.*;
import java.nio.file.*;
import java.security.*;
import java.security.cert.*;
import java.util.*;
import java.util.jar.*;
public class VerifyBundleSignature {
 public static void main(String[] args) throws Exception {
  byte[] expected = MessageDigest.getInstance("SHA-256").digest(Files.readAllBytes(Path.of(args[1])));
  int checked = 0;
  try (JarFile jar = new JarFile(args[0], true)) {
   for (JarEntry entry : Collections.list(jar.entries())) {
    if (entry.isDirectory() || entry.getName().startsWith("META-INF/")) continue;
    try (InputStream stream = jar.getInputStream(entry)) { stream.transferTo(OutputStream.nullOutputStream()); }
    CodeSigner[] signers = entry.getCodeSigners();
    if (signers == null || signers.length != 1) throw new SecurityException("Unsigned or multiply signed entry: " + entry.getName());
    byte[] actual = MessageDigest.getInstance("SHA-256").digest(signers[0].getSignerCertPath().getCertificates().get(0).getEncoded());
    if (!MessageDigest.isEqual(expected, actual)) throw new SecurityException("Unexpected signing certificate: " + entry.getName());
    checked++;
   }
  }
  if (checked == 0) throw new SecurityException("No signed bundle files");
  System.out.println("Verified upload-key signature on " + checked + " bundle entries.");
 }
}
'@
    [IO.File]::WriteAllText($signatureCheck, $signatureSource, [Text.UTF8Encoding]::new($false))
    & $javac -encoding UTF-8 -d $verificationDirectory $signatureCheck
    if ($LASTEXITCODE -ne 0) { throw 'Could not compile bundle signature verification.' }
    & $java -cp $verificationDirectory VerifyBundleSignature $aab $publicCertificate
    if ($LASTEXITCODE -ne 0) { throw 'The signed bundle did not pass certificate and entry verification.' }
    $nativeClasses = Join-Path $buildDirectory 'app\intermediates\javac\release\compileReleaseJavaWithJavac\classes'
    & $javac -cp "$androidJar;$nativeClasses" -d $verificationDirectory (Join-Path $androidDirectory 'tests\OneDriveClientValidationTest.java') (Join-Path $androidDirectory 'tests\GoogleDriveValidationTest.java')
    if ($LASTEXITCODE -ne 0) { throw 'Could not compile the native validation checks.' }
    $nativeCheckOutput = @(& $java -cp "$androidJar;$nativeClasses;$verificationDirectory" io.github.zweeee.znote.OneDriveClientValidationTest)
    $nativeCheckExitCode = $LASTEXITCODE
    $nativeCheckOutput | ForEach-Object { Write-Host $_ }
    if ($nativeCheckExitCode -ne 0) { throw 'Native validation checks failed.' }
    $nativeCheckSummary = @($nativeCheckOutput | Select-String -Pattern '^OneDrive client validation: ([1-9][0-9]*) checks passed\.$')
    if ($nativeCheckSummary.Count -ne 1) { throw 'Native validation did not report one unambiguous positive check count.' }
    $nativeCheckCount = [int]$nativeCheckSummary[0].Matches[0].Groups[1].Value
    $googleOutput = @(& $java -cp "$androidJar;$nativeClasses;$verificationDirectory" io.github.zweeee.znote.GoogleDriveValidationTest)
    if ($LASTEXITCODE -ne 0) { throw 'Native Google Drive checks failed.' }
    $googleOutput | ForEach-Object { Write-Host $_ }
    $googleSummary = @($googleOutput | Select-String -Pattern '^Google Drive client validation: ([1-9][0-9]*) checks passed\.$')
    if ($googleSummary.Count -ne 1) { throw 'Missing Google Drive check count.' }
    $nativeCheckCount += [int]$googleSummary[0].Matches[0].Groups[1].Value
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($aab)
    $sourceHashes = @{}
    try {
        $generatedAssets = Join-Path $buildDirectory 'app\generated\znoteAssets'
        $expectedAssets = @(Get-ChildItem -LiteralPath $generatedAssets -Recurse -File | ForEach-Object { 'base/assets/' + $_.FullName.Substring($generatedAssets.Length + 1).Replace('\', '/') })
        $packagedAssets = @($archive.Entries | Where-Object { $_.FullName.StartsWith('base/assets/') -and -not $_.FullName.EndsWith('/') } | ForEach-Object FullName)
        if ($packagedAssets.Count -ne 41 -or @(Compare-Object $expectedAssets $packagedAssets).Count -ne 0) { throw 'Unexpected application asset set in the AAB.' }
        foreach ($asset in $packagedAssets) {
            $stream = $archive.GetEntry($asset).Open()
            $hasher = [Security.Cryptography.SHA256]::Create()
            try { $hash = ([BitConverter]::ToString($hasher.ComputeHash($stream))).Replace('-', '').ToLowerInvariant() }
            finally { $hasher.Dispose(); $stream.Dispose() }
            $stagedFile = Join-Path $generatedAssets ($asset.Substring('base/assets/'.Length).Replace('/', '\'))
            if ($hash -ne (Get-FileHash -LiteralPath $stagedFile -Algorithm SHA256).Hash.ToLowerInvariant()) { throw "Packaged bytes differ from staging: $asset" }
            $sourceName = $asset.Substring('base/assets/www/'.Length)
            if ($sourceName -in @('app/js/settings.js', 'app/js/home.js', 'app/js/mobile.js', 'app/js/google-drive.js', 'app/js/sync.js', 'app/css/shell.css', 'app/css/mobile.css')) {
                if ($hash -ne (Get-FileHash -LiteralPath (Join-Path $repositoryRoot $sourceName) -Algorithm SHA256).Hash.ToLowerInvariant()) { throw "The bundle has stale source bytes: $sourceName" }
                $sourceHashes[$sourceName] = $hash
            }
        }
        if ($sourceHashes.Count -ne 7) { throw 'Missing current feature or backup sources in bundle.' }
        $bridge = Get-Content -LiteralPath (Join-Path $generatedAssets 'www\android.js') -Raw
        $webVersion = Get-Content -LiteralPath (Join-Path $generatedAssets 'www\app\js\version.js') -Raw
        if (-not $webVersion.Contains("window.ZN.version = '2.8.0';")) { throw 'Unexpected mobile UI version.' }
        if (-not $bridge.Contains("window.ZNoteMobileConfig.distribution = 'google-play'")) { throw 'The Google Play update routing flag is missing.' }
    } finally { $archive.Dispose() }
    $destination = Join-Path $outputDirectory ("Z-Note-Android-$versionName-Play.aab")
    Copy-Item -LiteralPath $aab -Destination $destination -Force
    Copy-Item -LiteralPath $manifestPath -Destination (Join-Path $outputDirectory 'verified-manifest.xml') -Force
    $bundleHash = (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash.ToLowerInvariant()
    $certificateHash = (Get-FileHash -LiteralPath $publicCertificate -Algorithm SHA256).Hash.ToLowerInvariant()
    "$bundleHash  $([IO.Path]::GetFileName($destination))" | Set-Content -LiteralPath ($destination + '.sha256') -Encoding ASCII
    [ordered]@{applicationId=$package;versionName=$versionName;versionCode=[int]$versionCode;targetSdk=[int]$targetSdk;minSdk=[int]$minSdk;debuggable=$false;distribution='google-play';bundle=$destination;bytes=(Get-Item -LiteralPath $destination).Length;sha256=$bundleHash;uploadCertificateSha256=$certificateHash;verifiedAssets=$packagedAssets.Count;currentSources=$sourceHashes;nativeChecks=$nativeCheckCount;deviceAndCloudTests='Pending';releaseTrack='Local release candidate, not uploaded'} | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $outputDirectory 'play-bundle-validation.json') -Encoding UTF8
    Write-Host "Google Play release candidate AAB: $destination"
    Write-Host "Version: $versionName ($versionCode); target API $targetSdk; debuggable false"
    Write-Host "SHA-256: $bundleHash"
    Write-Host "Public upload-certificate SHA-256: $certificateHash"
    Write-Host "Verified $($packagedAssets.Count) application-only assets and current backup/expense/mobile source bytes."
    Write-Host 'Use Play App Signing for distribution. The old debug-signed APK cannot be updated in place by a different Play signing certificate; preserve notes with backup and restore before migrating.'
} finally {
    foreach ($name in $envNames) { [Environment]::SetEnvironmentVariable($name, $previousEnv[$name], 'Process') }
    if ($null -ne $securePassword) { $securePassword.Dispose() }
    Remove-Variable password,securePassword -ErrorAction SilentlyContinue
}

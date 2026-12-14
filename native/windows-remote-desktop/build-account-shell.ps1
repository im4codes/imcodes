param(
  [string]$ArtifactRoot = (Join-Path $env:TEMP 'imcodes-account-shell'),
  [string]$VisualStudioRoot = '',
  [string]$CodeSigningCertificateThumbprint = '',
  [string]$ExpectedSignerSha256 = '',
  [string]$TimestampUrl = '',
  [ValidateSet('', 'pfx', 'azure')]
  [string]$SigningMode = '',
  [string]$AzureDlibPath = '',
  [string]$AzureMetadataPath = '',
  [switch]$RunNativeTests
)

$ErrorActionPreference = 'Stop'
$SourceDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepositoryRoot = Split-Path -Parent (Split-Path -Parent $SourceDirectory)
$SigningScript = Join-Path $RepositoryRoot 'scripts\windows-sign-release-artifact.ps1'
$AzurePublisherId = 'azure:e4fb3774-a811-4ea7-a5ff-e64fa131fd69'

$HasAzureHints = ($env:IMCODES_WINDOWS_SIGNING_MODE -eq 'azure') -or
  (-not [string]::IsNullOrWhiteSpace($AzureDlibPath)) -or
  (-not [string]::IsNullOrWhiteSpace($AzureMetadataPath)) -or
  (-not [string]::IsNullOrWhiteSpace($env:IMCODES_AZURE_SIGNING_DLIB_PATH)) -or
  (-not [string]::IsNullOrWhiteSpace($env:IMCODES_AZURE_SIGNING_METADATA_PATH))

$EffectiveSigningMode = if (-not [string]::IsNullOrWhiteSpace($SigningMode)) {
  $SigningMode
} elseif ($HasAzureHints -and [string]::IsNullOrWhiteSpace($CodeSigningCertificateThumbprint)) {
  'azure'
} else {
  'pfx'
}

if ($EffectiveSigningMode -eq 'azure') {
  if (-not [string]::IsNullOrWhiteSpace($CodeSigningCertificateThumbprint)) {
    throw 'Cannot combine Azure Artifact Signing with CodeSigningCertificateThumbprint.'
  }
} else {
  if ($CodeSigningCertificateThumbprint -notmatch '^[0-9A-Fa-f]{40}$') {
    throw 'A release Authenticode certificate thumbprint is required.'
  }
  if ($ExpectedSignerSha256 -notmatch '^[0-9A-Fa-f]{64}$') {
    throw 'ExpectedSignerSha256 must be SHA-256 hex.'
  }
}
if ([string]::IsNullOrWhiteSpace($VisualStudioRoot)) {
  $VsWhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
  if (Test-Path -LiteralPath $VsWhere -PathType Leaf) {
    $VisualStudioRoot = (& $VsWhere -latest -products * `
      -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 `
      -property installationPath).Trim()
  }
}
$VsDevCmd = Join-Path $VisualStudioRoot 'Common7\Tools\VsDevCmd.bat'
if ([string]::IsNullOrWhiteSpace($VisualStudioRoot) -or
    -not (Test-Path -LiteralPath $VsDevCmd -PathType Leaf)) {
  throw 'Visual Studio C++ toolchain not found.'
}

$ArtifactRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ArtifactRoot)
$BuildRoot = Join-Path $ArtifactRoot 'build'
$Overlay = Join-Path $BuildRoot 'third_party\imcodes_remote_desktop'
$ReleaseRoot = Join-Path $ArtifactRoot 'release'
Remove-Item -Recurse -Force -LiteralPath $BuildRoot -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $Overlay, $ReleaseRoot | Out-Null

$ProductionSources = @(
  'account_shell.h',
  'account_shell.cc',
  'account_shell_ui.cc',
  'account_shell_main.cc',
  'account_shell_policy.h',
  'account_shell_policy.cc',
  'brand_logo_generated.h'
)
foreach ($Name in $ProductionSources) {
  $Source = Get-Item -LiteralPath (Join-Path $SourceDirectory $Name)
  if ($Source.PSIsContainer -or
      ($Source.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
    throw "Invalid account shell source: $Name"
  }
  Copy-Item -LiteralPath $Source.FullName -Destination (Join-Path $Overlay $Name)
}

$AccountShell = Join-Path $ReleaseRoot 'imcodes-remote-desktop-account-shell.exe'
$ObjectRoot = Join-Path $BuildRoot 'obj'
New-Item -ItemType Directory -Force -Path $ObjectRoot | Out-Null
$CompileSources = @(
  (Join-Path $Overlay 'account_shell.cc'),
  (Join-Path $Overlay 'account_shell_ui.cc'),
  (Join-Path $Overlay 'account_shell_main.cc'),
  (Join-Path $Overlay 'account_shell_policy.cc')
)
$QuotedSources = ($CompileSources | ForEach-Object { '"' + $_ + '"' }) -join ' '
$CompileCommand = 'call "' + $VsDevCmd + '" -arch=amd64 -host_arch=amd64 && ' +
  'cl.exe /nologo /std:c++20 /permissive- /W4 /WX /O2 /MT /EHsc ' +
  '/DUNICODE /D_UNICODE /I"' + $BuildRoot + '" /Fo"' + $ObjectRoot + '\\" ' +
  $QuotedSources + ' /Fe:"' + $AccountShell + '" /link /SUBSYSTEM:WINDOWS ' +
  '/PDB:"' + (Join-Path $BuildRoot 'account-shell.pdb') + '" ' +
  'bcrypt.lib crypt32.lib gdi32.lib msimg32.lib ole32.lib shell32.lib ' +
  'user32.lib winhttp.lib ws2_32.lib'
& $env:ComSpec /d /s /c $CompileCommand
if ($LASTEXITCODE -ne 0 -or
    -not (Test-Path -LiteralPath $AccountShell -PathType Leaf)) {
  throw 'Account shell compilation failed.'
}

if ($RunNativeTests) {
  $SelfTest = Join-Path $BuildRoot 'account-shell-policy-selftest.exe'
  $SelfTestSource = Join-Path $SourceDirectory 'account_shell_policy_selftest.cc'
  $PolicySource = Join-Path $Overlay 'account_shell_policy.cc'
  $SelfTestCommand = 'call "' + $VsDevCmd + '" -arch=amd64 -host_arch=amd64 && ' +
    'cl.exe /nologo /std:c++20 /permissive- /W4 /WX /O2 /MT /EHsc ' +
    '/I"' + $BuildRoot + '" /Fo"' + $ObjectRoot + '\\" "' +
    $SelfTestSource + '" "' + $PolicySource + '" /Fe:"' + $SelfTest + '"'
  & $env:ComSpec /d /s /c $SelfTestCommand
  if ($LASTEXITCODE -ne 0) { throw 'Account shell policy test compilation failed.' }
  & $SelfTest
  if ($LASTEXITCODE -ne 0) { throw 'Account shell policy tests failed.' }
}

# This artifact never ships unsigned. On any signing or verification failure,
# remove the executable so an unsigned qualification output cannot be mistaken
# for a releasable account shell.
try {
  if ($EffectiveSigningMode -eq 'azure') {
    $EffectiveTimestampUrl = if (-not [string]::IsNullOrWhiteSpace($TimestampUrl)) { $TimestampUrl } else { 'http://timestamp.acs.microsoft.com' }
    $AzureArgs = @(
      '-SigningMode', 'azure',
      '-ExpectedSignerIdentity', $AzurePublisherId,
      '-TimestampUrl', $EffectiveTimestampUrl
    )
    if (-not [string]::IsNullOrWhiteSpace($AzureDlibPath)) { $AzureArgs += @('-AzureDlibPath', $AzureDlibPath) }
    if (-not [string]::IsNullOrWhiteSpace($AzureMetadataPath)) { $AzureArgs += @('-AzureMetadataPath', $AzureMetadataPath) }
    & $SigningScript -Mode Sign -ArtifactPath $AccountShell @AzureArgs
  } else {
    $EffectiveTimestampUrl = if (-not [string]::IsNullOrWhiteSpace($TimestampUrl)) { $TimestampUrl } else { 'http://timestamp.digicert.com' }
    & $SigningScript -Mode Sign -ArtifactPath $AccountShell `
      -CodeSigningCertificateThumbprint $CodeSigningCertificateThumbprint `
      -ExpectedSignerSha256 $ExpectedSignerSha256 -TimestampUrl $EffectiveTimestampUrl
  }
  if ($LASTEXITCODE -ne 0) { throw 'Account shell signing failed.' }
} catch {
  Remove-Item -Force -LiteralPath $AccountShell -ErrorAction SilentlyContinue
  throw
}

$Signature = Get-AuthenticodeSignature -LiteralPath $AccountShell
if ($null -eq $Signature.SignerCertificate -or
    $Signature.Status -ne [Management.Automation.SignatureStatus]::Valid) {
  Remove-Item -Force -LiteralPath $AccountShell -ErrorAction SilentlyContinue
  throw "Account shell Authenticode verification failed: $($Signature.Status)"
}
$SignerHasher = [Security.Cryptography.SHA256]::Create()
try {
  $ActualSignerSha256 = [BitConverter]::ToString(
    $SignerHasher.ComputeHash($Signature.SignerCertificate.RawData)
  ).Replace('-', '').ToLowerInvariant()
} finally {
  $SignerHasher.Dispose()
}

$Digest = (Get-FileHash -LiteralPath $AccountShell -Algorithm SHA256).Hash.ToLowerInvariant()
$File = Get-Item -LiteralPath $AccountShell
$Manifest = [ordered]@{
  schemaVersion = 1
  artifact = $File.Name
  size = $File.Length
  sha256 = $Digest
  signerSha256 = $ActualSignerSha256
  nativeClient = 'imcodes-controlled-shell-v1'
}
if ($EffectiveSigningMode -eq 'azure') {
  $Manifest.signerIdentity = $AzurePublisherId
}
$Manifest | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath `
  (Join-Path $ReleaseRoot 'account-shell-manifest.json') -Encoding utf8NoBOM
Write-Host "Signed account shell: $AccountShell"

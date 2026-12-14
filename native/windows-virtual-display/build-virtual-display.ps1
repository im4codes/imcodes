param(
  [string]$ArtifactRoot = 'E:\imcodes-build-output\virtual-display',
  [string]$VisualStudioRoot = '',
  [string]$DriverKitBin = '',
  [Parameter(Mandatory = $true)][string]$ThirdPartyNoticesPath,
  [string]$CodeSigningCertificateThumbprint = '',
  [string]$CodeSigningTimestampUrl = '',
  [ValidateSet('', 'pfx', 'azure')]
  [string]$SigningMode = '',
  [string]$AzureDlibPath = '',
  [string]$AzureMetadataPath = '',
  [switch]$RequireAuthenticodeSignature
)

$ErrorActionPreference = 'Stop'
$SourceDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
$Project = Join-Path $SourceDirectory 'imcodes-virtual-display.vcxproj'
$BuildOutput = Join-Path $SourceDirectory 'out'

if ([string]::IsNullOrWhiteSpace($ArtifactRoot) -or
    [System.IO.Path]::GetPathRoot($ArtifactRoot) -eq $ArtifactRoot) {
  throw 'ArtifactRoot must be a dedicated non-root directory.'
}
if (-not (Test-Path -LiteralPath $ThirdPartyNoticesPath -PathType Leaf)) {
  throw 'Pinned WebRTC third-party notices are required.'
}
if ([string]::IsNullOrWhiteSpace($VisualStudioRoot)) {
  if (Test-Path 'C:\BuildTools\VC\Auxiliary\Build\Microsoft.VCToolsVersion.default.txt') {
    $VisualStudioRoot = 'C:\BuildTools'
  } else {
    $VsWhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (Test-Path $VsWhere) {
      $VisualStudioRoot = (& $VsWhere -latest -products * `
        -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 `
        -property installationPath).Trim()
    }
  }
}
$MsBuild = Join-Path $VisualStudioRoot 'MSBuild\Current\Bin\amd64\MSBuild.exe'
if (-not (Test-Path $MsBuild)) {
  $MsBuild = Join-Path $VisualStudioRoot 'MSBuild\Current\Bin\MSBuild.exe'
}
if (-not (Test-Path $MsBuild)) { throw 'MSBuild was not found.' }
if ([string]::IsNullOrWhiteSpace($DriverKitBin)) {
  $RepositoryRoot = Split-Path -Parent (Split-Path -Parent $SourceDirectory)
  $DriverKitResolver = Join-Path $RepositoryRoot 'scripts\resolve-windows-driver-kit.ps1'
  $DriverKitBin = (& $DriverKitResolver).Trim()
}
$Inf2Cat = Join-Path $DriverKitBin 'x86\inf2cat.exe'
$SignTool = Join-Path $DriverKitBin 'x64\signtool.exe'
if (-not (Test-Path -LiteralPath $Inf2Cat -PathType Leaf) -or
    -not (Test-Path -LiteralPath $SignTool -PathType Leaf)) {
  throw 'Resolved Windows Driver Kit is missing inf2cat.exe or signtool.exe.'
}

& $MsBuild $Project '/t:Clean;Build' '/p:Configuration=Release' `
  '/p:Platform=x64' '/p:SignMode=Off' '/m:2'
if ($LASTEXITCODE -ne 0) { throw 'Virtual display driver build failed.' }

$Dll = Get-ChildItem $BuildOutput -Recurse -Filter 'imcodes-virtual-display.dll' |
  Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
if (-not $Dll) { throw 'Built virtual display driver DLL was not found.' }
$BuiltInf = Join-Path $BuildOutput 'imcodes-virtual-display.inf'
if (-not (Test-Path $BuiltInf)) { throw 'Stamped virtual display INF was not found.' }
Remove-Item -Recurse -Force $ArtifactRoot -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $ArtifactRoot | Out-Null
Copy-Item -LiteralPath $Dll.FullName -Destination (Join-Path $ArtifactRoot $Dll.Name)
Copy-Item -LiteralPath $BuiltInf -Destination $ArtifactRoot
Copy-Item -LiteralPath (Join-Path $SourceDirectory 'LICENSE.microsoft.txt') -Destination $ArtifactRoot
Copy-Item -LiteralPath $ThirdPartyNoticesPath `
  -Destination (Join-Path $ArtifactRoot 'THIRD_PARTY_NOTICES.webrtc.md')

$AzurePublisherId = 'azure:e4fb3774-a811-4ea7-a5ff-e64fa131fd69'
$RepositoryRoot = Split-Path -Parent (Split-Path -Parent $SourceDirectory)
$EffectiveSigningMode = if (-not [string]::IsNullOrWhiteSpace($SigningMode)) {
  $SigningMode.Trim().ToLowerInvariant()
} elseif (-not [string]::IsNullOrWhiteSpace($env:IMCODES_WINDOWS_SIGNING_MODE)) {
  ([string]$env:IMCODES_WINDOWS_SIGNING_MODE).Trim().ToLowerInvariant()
} elseif (([string]::IsNullOrWhiteSpace($CodeSigningCertificateThumbprint)) -and (
    -not [string]::IsNullOrWhiteSpace($AzureDlibPath) -or
    -not [string]::IsNullOrWhiteSpace($AzureMetadataPath) -or
    -not [string]::IsNullOrWhiteSpace($env:IMCODES_AZURE_SIGNING_DLIB_PATH) -or
    -not [string]::IsNullOrWhiteSpace($env:IMCODES_AZURE_SIGNING_METADATA_PATH))) {
  'azure'
} elseif (-not [string]::IsNullOrWhiteSpace($CodeSigningCertificateThumbprint)) {
  'pfx'
} else {
  ''
}

$TempAzureMetadata = ''
$ResolvedAzureDlib = ''
$ResolvedAzureMetadata = ''
if ($EffectiveSigningMode -eq 'azure') {
  if (-not [string]::IsNullOrWhiteSpace($CodeSigningCertificateThumbprint)) {
    throw 'Cannot combine Azure Artifact Signing with CodeSigningCertificateThumbprint.'
  }
  $EffectiveDlib = if (-not [string]::IsNullOrWhiteSpace($AzureDlibPath)) { $AzureDlibPath.Trim() } else { ([string]$env:IMCODES_AZURE_SIGNING_DLIB_PATH).Trim() }
  if ([string]::IsNullOrWhiteSpace($EffectiveDlib) -or -not (Test-Path -LiteralPath $EffectiveDlib -PathType Leaf)) {
    throw 'Azure Artifact Signing requires an existing Azure.CodeSigning.Dlib.dll.'
  }
  $ResolvedAzureDlib = (Resolve-Path -LiteralPath $EffectiveDlib).Path
  foreach ($credVar in @('AZURE_CLIENT_ID', 'AZURE_TENANT_ID', 'AZURE_CLIENT_SECRET')) {
    if ([string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($credVar))) {
      throw "Azure Artifact Signing requires environment variable $credVar."
    }
  }
  $EffectiveMeta = if (-not [string]::IsNullOrWhiteSpace($AzureMetadataPath)) { $AzureMetadataPath.Trim() } else { ([string]$env:IMCODES_AZURE_SIGNING_METADATA_PATH).Trim() }
  if (-not [string]::IsNullOrWhiteSpace($EffectiveMeta)) {
    if (-not (Test-Path -LiteralPath $EffectiveMeta -PathType Leaf)) {
      throw "Azure signing metadata file was not found: $EffectiveMeta"
    }
    $ResolvedAzureMetadata = (Resolve-Path -LiteralPath $EffectiveMeta).Path
  } else {
    $Endpoint = ([string]$env:AZURE_ARTIFACT_SIGNING_ENDPOINT).Trim()
    $Account = ([string]$env:AZURE_ARTIFACT_SIGNING_ACCOUNT).Trim()
    $Profile = ([string]$env:AZURE_ARTIFACT_SIGNING_PROFILE).Trim()
    if ([string]::IsNullOrWhiteSpace($Endpoint) -or [string]::IsNullOrWhiteSpace($Account) -or [string]::IsNullOrWhiteSpace($Profile)) {
      throw 'Azure Artifact Signing requires IMCODES_AZURE_SIGNING_METADATA_PATH or AZURE_ARTIFACT_SIGNING_ENDPOINT, AZURE_ARTIFACT_SIGNING_ACCOUNT, and AZURE_ARTIFACT_SIGNING_PROFILE.'
    }
    $TempAzureMetadata = Join-Path $env:TEMP ("imcodes-vd-azure-" + [Guid]::NewGuid().ToString('N') + '.json')
    [IO.File]::WriteAllText($TempAzureMetadata, ([ordered]@{
      Endpoint = $Endpoint
      CodeSigningAccountName = $Account
      CertificateProfileName = $Profile
    } | ConvertTo-Json -Depth 2), (New-Object Text.UTF8Encoding($false)))
    $ResolvedAzureMetadata = $TempAzureMetadata
  }
  if ([string]::IsNullOrWhiteSpace($CodeSigningTimestampUrl)) {
    $CodeSigningTimestampUrl = 'http://timestamp.acs.microsoft.com'
  }
}

try {
if ($EffectiveSigningMode -eq 'azure') {
  $DllPath = Join-Path $ArtifactRoot $Dll.Name
  $Arguments = @(
    'sign', '/fd', 'sha256',
    '/tr', $CodeSigningTimestampUrl, '/td', 'sha256',
    '/dlib', $ResolvedAzureDlib,
    '/dmdf', $ResolvedAzureMetadata
  )
  $Arguments += $DllPath
  & $SignTool @Arguments
  if ($LASTEXITCODE -ne 0) { throw "Signing failed: $DllPath" }
} elseif (-not [string]::IsNullOrWhiteSpace($CodeSigningCertificateThumbprint)) {
  if ($CodeSigningCertificateThumbprint -notmatch '^[0-9A-Fa-f]{40}$') {
    throw 'CodeSigningCertificateThumbprint must be a SHA-1 certificate thumbprint.'
  }
  $DllPath = Join-Path $ArtifactRoot $Dll.Name
  $Arguments = @('sign', '/sha1', $CodeSigningCertificateThumbprint, '/fd', 'sha256')
  if (-not [string]::IsNullOrWhiteSpace($CodeSigningTimestampUrl)) {
    $Arguments += @('/tr', $CodeSigningTimestampUrl, '/td', 'sha256')
  }
  $Arguments += $DllPath
  & $SignTool @Arguments
  if ($LASTEXITCODE -ne 0) { throw "Signing failed: $DllPath" }
}

# The catalog must hash the FINAL signed driver bytes. Signing the DLL after
# Inf2Cat invalidates its catalog membership even though both files have valid
# individual Authenticode signatures.
& $Inf2Cat "/driver:$ArtifactRoot" '/os:10_X64' '/uselocaltime'
if ($LASTEXITCODE -ne 0) { throw 'Virtual display catalog generation failed.' }
$Catalog = Join-Path $ArtifactRoot 'imcodes-virtual-display.cat'
if (-not (Test-Path $Catalog)) { throw 'Virtual display catalog was not created.' }

if ($EffectiveSigningMode -eq 'azure') {
  $Arguments = @(
    'sign', '/fd', 'sha256',
    '/tr', $CodeSigningTimestampUrl, '/td', 'sha256',
    '/dlib', $ResolvedAzureDlib,
    '/dmdf', $ResolvedAzureMetadata
  )
  $Arguments += $Catalog
  & $SignTool @Arguments
  if ($LASTEXITCODE -ne 0) { throw "Signing failed: $Catalog" }
} elseif (-not [string]::IsNullOrWhiteSpace($CodeSigningCertificateThumbprint)) {
  $Arguments = @('sign', '/sha1', $CodeSigningCertificateThumbprint, '/fd', 'sha256')
  if (-not [string]::IsNullOrWhiteSpace($CodeSigningTimestampUrl)) {
    $Arguments += @('/tr', $CodeSigningTimestampUrl, '/td', 'sha256')
  }
  $Arguments += $Catalog
  & $SignTool @Arguments
  if ($LASTEXITCODE -ne 0) { throw "Signing failed: $Catalog" }
}
} finally {
  if (-not [string]::IsNullOrWhiteSpace($TempAzureMetadata)) {
    Remove-Item -LiteralPath $TempAzureMetadata -Force -ErrorAction SilentlyContinue
  }
}

$Files = @(
  'imcodes-virtual-display.dll',
  'imcodes-virtual-display.inf',
  'imcodes-virtual-display.cat',
  'LICENSE.microsoft.txt',
  'THIRD_PARTY_NOTICES.webrtc.md'
)
$FileManifest = @()
foreach ($Name in $Files) {
  $Path = Join-Path $ArtifactRoot $Name
  if (-not (Test-Path -LiteralPath $Path)) { throw "Missing driver package file: $Name" }
  $FileManifest += [ordered]@{
    name = $Name
    size = (Get-Item -LiteralPath $Path).Length
    sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
  }
}
foreach ($SignedFile in @('imcodes-virtual-display.dll', 'imcodes-virtual-display.cat')) {
  $Signature = Get-AuthenticodeSignature -LiteralPath (Join-Path $ArtifactRoot $SignedFile)
  if ($RequireAuthenticodeSignature -and
      $Signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid) {
    throw "Virtual display signature verification failed: $SignedFile ($($Signature.Status))"
  }
}
if ($RequireAuthenticodeSignature) {
  & $SignTool verify /pa /c $Catalog (Join-Path $ArtifactRoot 'imcodes-virtual-display.dll')
  if ($LASTEXITCODE -ne 0) {
    throw 'Virtual display DLL is not a valid member of the signed catalog.'
  }
}
if ($EffectiveSigningMode -eq 'azure') {
  foreach ($AzureVerifyFile in @('imcodes-virtual-display.dll', 'imcodes-virtual-display.cat')) {
    & (Join-Path $RepositoryRoot 'scripts\windows-sign-release-artifact.ps1') `
      -Mode Verify `
      -ArtifactPath (Join-Path $ArtifactRoot $AzureVerifyFile) `
      -SigningMode azure `
      -ExpectedSignerIdentity $AzurePublisherId
    if ($LASTEXITCODE -ne 0) {
      throw "Virtual display signer identity verification failed: $AzureVerifyFile"
    }
  }
}
$DllSignature = Get-AuthenticodeSignature -LiteralPath (Join-Path $ArtifactRoot 'imcodes-virtual-display.dll')
$CatalogSignature = Get-AuthenticodeSignature -LiteralPath $Catalog
if ($null -eq $DllSignature.SignerCertificate -or $null -eq $CatalogSignature.SignerCertificate) {
  throw 'Virtual display package requires signed DLL and catalog identities.'
}
$SignerHasher = [System.Security.Cryptography.SHA256]::Create()
try {
  $DllSignerSha256 = [BitConverter]::ToString(
    $SignerHasher.ComputeHash($DllSignature.SignerCertificate.RawData)
  ).Replace('-', '').ToLowerInvariant()
  $CatalogSignerSha256 = [BitConverter]::ToString(
    $SignerHasher.ComputeHash($CatalogSignature.SignerCertificate.RawData)
  ).Replace('-', '').ToLowerInvariant()
} finally {
  $SignerHasher.Dispose()
}
$VdManifest = [ordered]@{
  manifestVersion = 1
  hardwareId = 'ImcodesVirtualDisplay'
  dllSignerSha256 = $DllSignerSha256
  catalogSignerSha256 = $CatalogSignerSha256
  files = $FileManifest
}
if ($EffectiveSigningMode -eq 'azure') {
  $VdManifest.dllSignerIdentity = $AzurePublisherId
  $VdManifest.catalogSignerIdentity = $AzurePublisherId
}
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText(
  (Join-Path $ArtifactRoot 'imcodes-virtual-display.manifest.json'),
  ($VdManifest | ConvertTo-Json -Depth 4),
  $Utf8NoBom)
Write-Output "virtualDisplay=$ArtifactRoot"

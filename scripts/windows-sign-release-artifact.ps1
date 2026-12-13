param(
  [ValidateSet('Remove', 'Sign', 'Verify', 'Manifest')]
  [string]$Mode = 'Sign',

  [Parameter(Mandatory = $true)]
  [string]$ArtifactPath,

  [string]$CodeSigningCertificateThumbprint = '',

  [string]$ExpectedSignerSha256 = '',

  [string]$TimestampUrl = 'http://timestamp.digicert.com',

  # Manifest mode only. The requested execution level to write into or verify
  # against the PE application manifest.
  [ValidateSet('asInvoker', 'requireAdministrator', 'highestAvailable')]
  [string]$RequestedExecutionLevel = 'requireAdministrator',

  # Manifest mode only. Reads and checks the embedded requestedExecutionLevel
  # without modifying the artifact or stripping any Authenticode signature.
  [switch]$VerifyOnly
)

$ErrorActionPreference = 'Stop'
if ($VerifyOnly -and $Mode -ne 'Manifest') {
  throw '-VerifyOnly is only supported with -Mode Manifest.'
}
$SecurityModulePath = Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1'
if (-not (Test-Path -LiteralPath $SecurityModulePath -PathType Leaf)) {
  throw 'Windows PowerShell security module was not found.'
}
# The Node build can be launched by PowerShell 7. Its inherited PSModulePath
# points at PowerShell 7 modules, which Windows PowerShell 5.1 cannot load.
# Pin the in-box module belonging to this interpreter before using
# Get-AuthenticodeSignature so hosted runners and deployed Windows hosts use
# the same Authenticode implementation.
Import-Module -Name $SecurityModulePath -ErrorAction Stop
$ResolvedArtifact = (Resolve-Path -LiteralPath $ArtifactPath).Path
$KitRoot = 'C:\Program Files (x86)\Windows Kits\10\bin'
# Newest versioned SDK bin first, then the unversioned fallback. Shared by every
# SDK tool this script drives so signtool.exe and mt.exe can never be resolved
# from two different SDK installs.
function Resolve-WindowsSdkTool {
  param([Parameter(Mandatory = $true)][string]$ToolName)
  $Versioned = @(Get-ChildItem $KitRoot -Directory -ErrorAction Stop |
    Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+$' } |
    Sort-Object { [version]$_.Name } -Descending |
    ForEach-Object { Join-Path $_.FullName "x64\$ToolName" } |
    Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })
  $Unversioned = Join-Path $KitRoot "x64\$ToolName"
  return @($Versioned + $(if (Test-Path -LiteralPath $Unversioned -PathType Leaf) { $Unversioned }))[0]
}

function Remove-ArtifactAuthenticodeSignature {
  param(
    [Parameter(Mandatory = $true)][string]$ResolvedArtifact,
    [switch]$IfSigned
  )
  if ($IfSigned) {
    $ExistingSignature = Get-AuthenticodeSignature -LiteralPath $ResolvedArtifact
    if ($ExistingSignature.Status -eq [System.Management.Automation.SignatureStatus]::NotSigned -and
        $null -eq $ExistingSignature.SignerCertificate) {
      return
    }
  }
  $SignTool = Resolve-WindowsSdkTool -ToolName 'signtool.exe'
  if (-not $SignTool) { throw 'Windows SDK signtool.exe was not found.' }
  & $SignTool remove /s $ResolvedArtifact
  if ($LASTEXITCODE -ne 0) { throw 'Authenticode signature removal failed.' }
  $RemovedSignature = Get-AuthenticodeSignature -LiteralPath $ResolvedArtifact
  if ($RemovedSignature.Status -ne [System.Management.Automation.SignatureStatus]::NotSigned -or
      $null -ne $RemovedSignature.SignerCertificate) {
    throw "Authenticode signature removal was incomplete: $($RemovedSignature.Status)"
  }
}

function Read-ManifestFile {
  param(
    [Parameter(Mandatory = $true)][string]$ToolPath,
    [Parameter(Mandatory = $true)][string]$BinaryPath,
    [Parameter(Mandatory = $true)][string]$OutPath,
    [Parameter(Mandatory = $true)][string]$ErrorMessage
  )
  & $ToolPath -nologo -inputresource:"$BinaryPath;#1" -out:$OutPath
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $OutPath -PathType Leaf)) {
    throw $ErrorMessage
  }
  return Get-Content -LiteralPath $OutPath -Raw
}

function Parse-ManifestXmlDocument {
  param([Parameter(Mandatory = $true)][string]$ManifestXml)
  $Doc = New-Object System.Xml.XmlDocument
  $Doc.PreserveWhitespace = $true
  $Doc.XmlResolver = $null
  $Settings = New-Object System.Xml.XmlReaderSettings
  $Settings.DtdProcessing = [System.Xml.DtdProcessing]::Prohibit
  $Settings.XmlResolver = $null
  $StringReader = New-Object System.IO.StringReader($ManifestXml)
  try {
    $XmlReader = [System.Xml.XmlReader]::Create($StringReader, $Settings)
    try {
      $Doc.Load($XmlReader)
    } finally {
      $XmlReader.Dispose()
    }
  } finally {
    $StringReader.Dispose()
  }
  return $Doc
}

function Resolve-ManifestExecutionLevelNode {
  param([Parameter(Mandatory = $true)][xml]$Document)
  $NsMgr = New-Object System.Xml.XmlNamespaceManager($Document.NameTable)
  $NsMgr.AddNamespace('asm1', 'urn:schemas-microsoft-com:asm.v1')
  $NsMgr.AddNamespace('asm2', 'urn:schemas-microsoft-com:asm.v2')
  $NsMgr.AddNamespace('asm3', 'urn:schemas-microsoft-com:asm.v3')
  $Nodes = $Document.SelectNodes(
    '/asm1:assembly/asm3:trustInfo/asm3:security/asm3:requestedPrivileges/asm3:requestedExecutionLevel | /asm1:assembly/asm2:trustInfo/asm2:security/asm3:requestedPrivileges/asm3:requestedExecutionLevel',
    $NsMgr
  )
  if ($null -eq $Nodes -or $Nodes.Count -eq 0) {
    throw 'The PE application manifest declares no requestedExecutionLevel.'
  }
  if ($Nodes.Count -ne 1) {
    throw "The PE application manifest must declare exactly one requestedExecutionLevel, found $($Nodes.Count)."
  }
  $Node = $Nodes.Item(0)
  $LevelAttr = $Node.GetAttributeNode('level')
  if ($null -eq $LevelAttr -or [string]::IsNullOrWhiteSpace($LevelAttr.Value)) {
    throw 'The PE application manifest requestedExecutionLevel declares no level attribute.'
  }
  return [pscustomobject]@{
    Node = $Node
    LevelAttribute = $LevelAttr
  }
}

function Assert-ManifestExecutionLevel {
  param(
    [Parameter(Mandatory = $true)][string]$ManifestXml,
    [Parameter(Mandatory = $true)][string]$ExpectedLevel
  )
  $Doc = Parse-ManifestXmlDocument -ManifestXml $ManifestXml
  $Resolved = Resolve-ManifestExecutionLevelNode -Document $Doc
  if ($Resolved.LevelAttribute.Value -cne $ExpectedLevel) {
    throw "The PE application manifest declares level=$($Resolved.LevelAttribute.Value), expected $ExpectedLevel."
  }
}

function Set-ManifestExecutionLevel {
  param(
    [Parameter(Mandatory = $true)][string]$ManifestXml,
    [Parameter(Mandatory = $true)][string]$TargetLevel,
    [Parameter(Mandatory = $true)][string]$OutPath
  )
  $Doc = Parse-ManifestXmlDocument -ManifestXml $ManifestXml
  $Resolved = Resolve-ManifestExecutionLevelNode -Document $Doc
  $Resolved.LevelAttribute.Value = $TargetLevel
  $Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $Writer = New-Object System.IO.StreamWriter($OutPath, $false, $Utf8NoBom)
  try {
    $Doc.Save($Writer)
  } finally {
    $Writer.Dispose()
  }
}

if ($Mode -eq 'Manifest') {
  # Update or verify the UAC requested execution level.
  #
  # Controlled-node artifacts raise official node.exe's `asInvoker` to
  # `requireAdministrator` so double-clicked installers elevate cleanly, whereas
  # PC App bundles `resources\imcodes.exe` for spawning from an unelevated
  # desktop parent and resets it back to `asInvoker`.
  #
  # ORDERING IS LOAD-BEARING: rewriting `#1` with mt.exe on an already-signed
  # postject SEA executable leaves a malformed PE certificate table mismatch
  # that causes subsequent `signtool sign` to reject the binary with 0x800700C1
  # (ERROR_BAD_EXE_FORMAT). Write mode must therefore strip any existing
  # Authenticode signature (`signtool remove /s`) BEFORE mt.exe runs, and run
  # BEFORE Sign, whereas -VerifyOnly only reads `#1` via mt.exe without
  # modifying the artifact or stripping its Authenticode signature.
  $ManifestTool = Resolve-WindowsSdkTool -ToolName 'mt.exe'
  if (-not $ManifestTool) { throw 'Windows SDK mt.exe was not found.' }
  $Work = Join-Path ([System.IO.Path]::GetTempPath()) ("imcodes-manifest-" + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $Work | Out-Null
  try {
    $ManifestFile = Join-Path $Work 'app.manifest'
    $Xml = Read-ManifestFile `
      -ToolPath $ManifestTool `
      -BinaryPath $ResolvedArtifact `
      -OutPath $ManifestFile `
      -ErrorMessage 'Reading the existing PE application manifest failed.'

    if ($VerifyOnly) {
      Assert-ManifestExecutionLevel -ManifestXml $Xml -ExpectedLevel $RequestedExecutionLevel
      exit 0
    }

    # Strip any existing Authenticode signature prior to mt.exe resource writes;
    # unsigned local-dev binaries (`Status -eq NotSigned`, `$null -eq SignerCertificate`)
    # skip `signtool remove /s` cleanly.
    Remove-ArtifactAuthenticodeSignature -ResolvedArtifact $ResolvedArtifact -IfSigned

    # Replace only the level attribute on assembly/trustInfo/security/requestedPrivileges/requestedExecutionLevel;
    # uiAccess and every other element of the inherited manifest (supportedOS compatibility ids in particular)
    # survive untouched.
    Set-ManifestExecutionLevel -ManifestXml $Xml -TargetLevel $RequestedExecutionLevel -OutPath $ManifestFile
    & $ManifestTool -nologo -manifest $ManifestFile -outputresource:"$ResolvedArtifact;#1"
    if ($LASTEXITCODE -ne 0) { throw 'Writing the updated PE application manifest failed.' }

    # Read the level back out of the artifact itself. Trusting mt.exe's exit
    # code alone would let a silently-unchanged binary ship.
    $VerifyFile = Join-Path $Work 'verify.manifest'
    $VerifyXml = Read-ManifestFile `
      -ToolPath $ManifestTool `
      -BinaryPath $ResolvedArtifact `
      -OutPath $VerifyFile `
      -ErrorMessage 'Reading back the updated PE application manifest failed.'
    Assert-ManifestExecutionLevel -ManifestXml $VerifyXml -ExpectedLevel $RequestedExecutionLevel
  } finally {
    Remove-Item -LiteralPath $Work -Recurse -Force -ErrorAction SilentlyContinue
  }
  exit 0
}

if ($Mode -eq 'Remove') {
  Remove-ArtifactAuthenticodeSignature -ResolvedArtifact $ResolvedArtifact
  exit 0
}

$SignTool = Resolve-WindowsSdkTool -ToolName 'signtool.exe'
if (-not $SignTool) { throw 'Windows SDK signtool.exe was not found.' }

if ($ExpectedSignerSha256 -notmatch '^[0-9A-Fa-f]{64}$') {
  throw 'ExpectedSignerSha256 must be SHA-256 hex.'
}

if ($Mode -eq 'Sign') {
  if ($CodeSigningCertificateThumbprint -notmatch '^[0-9A-Fa-f]{40}$') {
    throw 'CodeSigningCertificateThumbprint must be a SHA-1 certificate thumbprint.'
  }
  $SignArguments = @(
    'sign', '/s', 'My', '/sha1', $CodeSigningCertificateThumbprint,
    '/fd', 'sha256'
  )
  if (-not [string]::IsNullOrWhiteSpace($TimestampUrl)) {
    $SignArguments += @('/tr', $TimestampUrl, '/td', 'sha256')
  }
  $SignArguments += $ResolvedArtifact

  & $SignTool @SignArguments
  if ($LASTEXITCODE -ne 0) { throw 'Windows release-artifact Authenticode signing failed.' }
}

$Signature = Get-AuthenticodeSignature -LiteralPath $ResolvedArtifact
if ($Signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid -or
    $null -eq $Signature.SignerCertificate) {
  throw "Windows release-artifact Authenticode verification failed: $($Signature.Status)"
}

$Sha256 = [System.Security.Cryptography.SHA256]::Create()
try {
  $ActualSignerSha256 = [BitConverter]::ToString(
    $Sha256.ComputeHash($Signature.SignerCertificate.RawData)
  ).Replace('-', '').ToLowerInvariant()
} finally {
  $Sha256.Dispose()
}
if ($ActualSignerSha256 -cne $ExpectedSignerSha256.ToLowerInvariant()) {
  throw 'Windows release-artifact signer does not match the compiled release trust anchor.'
}

& $SignTool verify /pa /all $ResolvedArtifact
if ($LASTEXITCODE -ne 0) { throw 'Windows release-artifact WinVerifyTrust policy verification failed.' }

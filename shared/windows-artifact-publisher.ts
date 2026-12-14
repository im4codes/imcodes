/**
 * Shared Windows release publisher identity constants and dual-trust helpers.
 *
 * Supports transitioning from the legacy pinned self-signed Authenticode leaf
 * SHA-256 to Azure Artifact Signing (Trusted Signing) short-lived certificates
 * issued for Lei Sun under the Microsoft Identity Verification Root CA 2020.
 */

import { replaceLiteralPlaceholders } from './template-replace.js';

export const WINDOWS_SIGNER_SHA256_RE = /^[a-f0-9]{64}$/u;

export const AZURE_ARTIFACT_SIGNING_PUBLISHER_ID = 'azure:e4fb3774-a811-4ea7-a5ff-e64fa131fd69';

/** DER SHA-256 of CN=Microsoft Identity Verification Root Certificate Authority 2020, O=Microsoft Corporation, C=US */
export const AZURE_ARTIFACT_SIGNING_ROOT_SHA256 =
  '5367f20c7ade0e2bca790915056d086b720c33c1fa2a2661acf787e3292e1270';

export const AZURE_ARTIFACT_SIGNING_SUBJECT = {
  CN: 'Lei Sun',
  O: 'Lei Sun',
  L: 'Kent',
  S: 'WA',
  C: 'US',
} as const;

export const AZURE_ARTIFACT_SIGNING_TIMESTAMP_URL = 'http://timestamp.acs.microsoft.com';
export const LEGACY_PFX_TIMESTAMP_URL = 'http://timestamp.digicert.com';

function formatSubjectDn(subject: typeof AZURE_ARTIFACT_SIGNING_SUBJECT, stateValue: string): string {
  return `CN=${subject.CN}, O=${subject.O}, L=${subject.L}, S=${stateValue}, C=${subject.C}`;
}

/**
 * Full Distinguished Name variants accepted by electron-updater's case-sensitive
 * `parseDn` check against `SignerCertificate.Subject` (`S=wa` vs `S=WA`).
 */
export const AZURE_ARTIFACT_SIGNING_PUBLISHER_NAMES = Object.freeze([
  formatSubjectDn(AZURE_ARTIFACT_SIGNING_SUBJECT, AZURE_ARTIFACT_SIGNING_SUBJECT.S.toLowerCase()),
  formatSubjectDn(AZURE_ARTIFACT_SIGNING_SUBJECT, AZURE_ARTIFACT_SIGNING_SUBJECT.S),
] as const);

export const WINDOWS_CODE_SIGNING_EKU_OID = '1.3.6.1.5.5.7.3.3';
export const AZURE_ARTIFACT_SIGNING_EKU_OID =
  '1.3.6.1.4.1.311.97.980526429.163243829.192580799.10579957';

export function isValidWindowsSignerSha256(value: unknown): value is string {
  return typeof value === 'string' && WINDOWS_SIGNER_SHA256_RE.test(value);
}

export function isValidWindowsSignerIdentity(value: unknown): value is string {
  return value === AZURE_ARTIFACT_SIGNING_PUBLISHER_ID;
}

export interface WindowsSignerManifestEntry {
  signerSha256?: string | null;
  signerIdentity?: string | null;
}

/**
 * Check whether a manifest signer entry is trusted by the compiled release anchor:
 * either an exact legacy leaf SHA-256 match, or a valid leaf SHA-256 paired with
 * the pinned Azure Artifact Signing publisher identity. Always fails closed when
 * the compiled anchor is empty/non-64-hex (e.g. dev builds).
 */
export function isTrustedWindowsSignerManifestEntry(
  entry: WindowsSignerManifestEntry,
  trustedCompiledSignerSha256: string,
): boolean {
  if (!isValidWindowsSignerSha256(trustedCompiledSignerSha256)) return false;
  if (!isValidWindowsSignerSha256(entry.signerSha256)) return false;
  if (entry.signerSha256 === trustedCompiledSignerSha256) return true;
  return entry.signerIdentity === AZURE_ARTIFACT_SIGNING_PUBLISHER_ID;
}

/**
 * Check whether a set of Windows signed component entries belong to a consistent
 * publisher: either every entry shares the exact same leaf SHA-256, or every
 * entry carries the pinned Azure Artifact Signing publisher identity (allowing
 * short-lived leaf rotation across components built in different steps).
 */
export function areConsistentWindowsSignerManifestEntries(
  entries: ReadonlyArray<WindowsSignerManifestEntry>,
): boolean {
  const present = entries.filter((entry) => entry.signerSha256 !== undefined || entry.signerIdentity !== undefined);
  if (present.length === 0) return true;
  for (const entry of present) {
    if (!isValidWindowsSignerSha256(entry.signerSha256)) return false;
    if (entry.signerIdentity !== undefined && entry.signerIdentity !== null && !isValidWindowsSignerIdentity(entry.signerIdentity)) {
      return false;
    }
  }
  const uniqueLeaves = new Set(present.map((entry) => entry.signerSha256 as string));
  if (uniqueLeaves.size <= 1) return true;
  return present.every((entry) => entry.signerIdentity === AZURE_ARTIFACT_SIGNING_PUBLISHER_ID);
}

const POWERSHELL_HELPERS_TEMPLATE = String.raw`
function Get-ImcodesCertificateSha256([System.Security.Cryptography.X509Certificates.X509Certificate2]$certificate) {
  $sha256 = [System.Security.Cryptography.SHA256]::Create()
  try {
    return [BitConverter]::ToString($sha256.ComputeHash($certificate.RawData)).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha256.Dispose()
  }
}

function Test-ImcodesAzureArtifactSigningCert([System.Security.Cryptography.X509Certificates.X509Certificate2]$certificate) {
  if ($null -eq $certificate) { return $false }
  $rdnLines = @($certificate.SubjectName.Format($true) -split "\r?\n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
  if ($rdnLines.Count -ne 5) { return $false }
  $seen = @{}
  foreach ($line in $rdnLines) {
    $eqIdx = $line.IndexOf('=')
    if ($eqIdx -le 0) { return $false }
    $key = $line.Substring(0, $eqIdx).Trim().ToUpperInvariant()
    $val = $line.Substring($eqIdx + 1).Trim()
    if ($key -eq 'ST') { $key = 'S' }
    if ($seen.ContainsKey($key)) { return $false }
    $seen[$key] = $val
  }
  if ($seen['CN'] -cne '__AZURE_SUBJECT_CN__') { return $false }
  if ($seen['O'] -cne '__AZURE_SUBJECT_O__') { return $false }
  if ($seen['L'] -cne '__AZURE_SUBJECT_L__') { return $false }
  if ($seen['S'] -ine '__AZURE_SUBJECT_S__') { return $false }
  if ($seen['C'] -cne '__AZURE_SUBJECT_C__') { return $false }
  $ekuExt = $certificate.Extensions['2.5.29.37'] -as [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]
  if ($null -eq $ekuExt) { return $false }
  $ekuOids = @($ekuExt.EnhancedKeyUsages | ForEach-Object { [string]$_.Value })
  if (($ekuOids -notcontains '__CODE_SIGNING_EKU__') -or ($ekuOids -notcontains '__AZURE_EKU__')) { return $false }
  $chain = New-Object System.Security.Cryptography.X509Certificates.X509Chain
  try {
    $chain.ChainPolicy.RevocationMode = [System.Security.Cryptography.X509Certificates.X509RevocationMode]::NoCheck
    $chain.ChainPolicy.VerificationFlags = [System.Security.Cryptography.X509Certificates.X509VerificationFlags]::NoFlag
    # Evaluate the chain within the leaf's validity window; Get-AuthenticodeSignature already enforced timestamped Validity.
    $chain.ChainPolicy.VerificationTime = $certificate.NotBefore.AddSeconds(1)
    if (-not $chain.Build($certificate)) { return $false }
    if ($chain.ChainElements.Count -lt 2) { return $false }
    $rootCert = $chain.ChainElements[$chain.ChainElements.Count - 1].Certificate
    if ($null -eq $rootCert) { return $false }
    if ((Get-ImcodesCertificateSha256 $rootCert) -cne '__AZURE_ROOT_SHA256__') { return $false }
    return $true
  } finally {
    $chain.Dispose()
  }
}

function Test-ImcodesTrustedReleaseSigner(
  [System.Management.Automation.Signature]$signature,
  [string]$expectedLegacySha256,
  [string]$expectedManifestSha256 = '',
  [string]$expectedManifestIdentity = ''
) {
  if ($null -eq $signature -or $null -eq $signature.SignerCertificate) { return $false }
  if ($expectedLegacySha256 -notmatch '^[a-f0-9]{64}$') { return $false }
  $actualSha256 = Get-ImcodesCertificateSha256 $signature.SignerCertificate
  if (-not [string]::IsNullOrEmpty($expectedManifestSha256)) {
    if ($actualSha256 -cne $expectedManifestSha256) { return $false }
  }
  if (-not [string]::IsNullOrEmpty($expectedManifestIdentity)) {
    if ($expectedManifestIdentity -cne '__AZURE_PUBLISHER_ID__') { return $false }
    if ($signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid) { return $false }
    return Test-ImcodesAzureArtifactSigningCert $signature.SignerCertificate
  }
  if ($actualSha256 -ceq $expectedLegacySha256) {
    return $signature.Status -eq [System.Management.Automation.SignatureStatus]::Valid
  }
  if ($signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid) { return $false }
  return Test-ImcodesAzureArtifactSigningCert $signature.SignerCertificate
}
`;

export function buildWindowsArtifactPublisherPowerShellHelpers(): string {
  return replaceLiteralPlaceholders(POWERSHELL_HELPERS_TEMPLATE, [
    ['__AZURE_SUBJECT_CN__', AZURE_ARTIFACT_SIGNING_SUBJECT.CN],
    ['__AZURE_SUBJECT_O__', AZURE_ARTIFACT_SIGNING_SUBJECT.O],
    ['__AZURE_SUBJECT_L__', AZURE_ARTIFACT_SIGNING_SUBJECT.L],
    ['__AZURE_SUBJECT_S__', AZURE_ARTIFACT_SIGNING_SUBJECT.S],
    ['__AZURE_SUBJECT_C__', AZURE_ARTIFACT_SIGNING_SUBJECT.C],
    ['__CODE_SIGNING_EKU__', WINDOWS_CODE_SIGNING_EKU_OID],
    ['__AZURE_EKU__', AZURE_ARTIFACT_SIGNING_EKU_OID],
    ['__AZURE_ROOT_SHA256__', AZURE_ARTIFACT_SIGNING_ROOT_SHA256],
    ['__AZURE_PUBLISHER_ID__', AZURE_ARTIFACT_SIGNING_PUBLISHER_ID],
  ]);
}

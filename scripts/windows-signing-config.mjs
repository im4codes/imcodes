import { join } from 'node:path';
import process from 'node:process';

export const WINDOWS_SIGNER_SHA256_RE = /^[a-f0-9]{64}$/;
export const WINDOWS_SIGNER_THUMBPRINT_RE = /^[a-f0-9]{40}$/i;

export const AZURE_ARTIFACT_SIGNING_PUBLISHER_ID = 'azure:e4fb3774-a811-4ea7-a5ff-e64fa131fd69';
export const AZURE_ARTIFACT_SIGNING_TIMESTAMP_URL = 'http://timestamp.acs.microsoft.com';
export const LEGACY_PFX_TIMESTAMP_URL = 'http://timestamp.digicert.com';

export const AZURE_ARTIFACT_SIGNING_PUBLISHER_NAMES = Object.freeze([
  'CN=Lei Sun, O=Lei Sun, L=Kent, S=wa, C=US',
  'CN=Lei Sun, O=Lei Sun, L=Kent, S=WA, C=US',
]);

/**
 * Resolve Windows PowerShell executable path fail-closed.
 */
export function resolveWindowsPowerShellPath(env = process.env) {
  const systemRoot = env.SystemRoot?.trim() || env.SYSTEMROOT?.trim();
  if (!systemRoot) {
    throw new Error('SystemRoot is required to locate Windows PowerShell');
  }
  return join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/**
 * Resolve and fail-closed validate Windows Authenticode signing configuration.
 * Supports Azure Artifact Signing (`azure`) and legacy PFX (`pfx`), returning `null`
 * when no signing configuration is supplied and `requireSigning` is false.
 */
export function resolveWindowsSigningConfig(env = process.env, options = {}) {
  const rawMode = String(options.mode ?? env.IMCODES_WINDOWS_SIGNING_MODE ?? '').trim().toLowerCase();
  if (rawMode && rawMode !== 'azure' && rawMode !== 'pfx') {
    throw new Error(`IMCODES_WINDOWS_SIGNING_MODE must be "azure" or "pfx" (received "${rawMode}")`);
  }

  const thumbprint = String(
    options.signingThumbprint ?? env.IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT ?? '',
  ).trim();
  const rawSha256 = String(
    options.expectedSignerSha256 ?? env.IMCODES_WINDOWS_SIGNING_CERT_SHA256 ?? '',
  ).trim().toLowerCase();

  const azureDlibPath = String(
    options.azureDlibPath ?? env.IMCODES_AZURE_SIGNING_DLIB_PATH ?? '',
  ).trim();
  const azureMetadataPath = String(
    options.azureMetadataPath ?? env.IMCODES_AZURE_SIGNING_METADATA_PATH ?? '',
  ).trim();
  const azureEndpoint = String(
    options.azureEndpoint ?? env.AZURE_ARTIFACT_SIGNING_ENDPOINT ?? '',
  ).trim();
  const azureAccount = String(
    options.azureAccount ?? env.AZURE_ARTIFACT_SIGNING_ACCOUNT ?? '',
  ).trim();
  const azureProfile = String(
    options.azureProfile ?? env.AZURE_ARTIFACT_SIGNING_PROFILE ?? '',
  ).trim();
  const azureClientId = String(options.azureClientId ?? env.AZURE_CLIENT_ID ?? '').trim();
  const azureTenantId = String(options.azureTenantId ?? env.AZURE_TENANT_ID ?? '').trim();
  const azureClientSecret = String(options.azureClientSecret ?? env.AZURE_CLIENT_SECRET ?? '').trim();

  const hasAzureSigningFields = Boolean(
    azureDlibPath || azureMetadataPath || azureEndpoint || azureAccount || azureProfile,
  );
  const useAzure = rawMode === 'azure' || (rawMode === '' && hasAzureSigningFields);

  if (useAzure) {
    if (thumbprint) {
      throw new Error(
        'Ambiguous Windows signing configuration: cannot combine Azure Artifact Signing with IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT',
      );
    }
    if (!azureDlibPath) {
      throw new Error(
        'Azure Artifact Signing requires IMCODES_AZURE_SIGNING_DLIB_PATH',
      );
    }
    const hasInlineMetadata = Boolean(azureEndpoint && azureAccount && azureProfile);
    if (!azureMetadataPath && !hasInlineMetadata) {
      throw new Error(
        'Azure Artifact Signing requires IMCODES_AZURE_SIGNING_METADATA_PATH or AZURE_ARTIFACT_SIGNING_ENDPOINT, AZURE_ARTIFACT_SIGNING_ACCOUNT, and AZURE_ARTIFACT_SIGNING_PROFILE',
      );
    }
    if (!azureClientId || !azureTenantId || !azureClientSecret) {
      throw new Error(
        'Azure Artifact Signing requires AZURE_CLIENT_ID, AZURE_TENANT_ID, and AZURE_CLIENT_SECRET',
      );
    }
    if (rawSha256 && !WINDOWS_SIGNER_SHA256_RE.test(rawSha256)) {
      throw new Error('IMCODES_WINDOWS_SIGNING_CERT_SHA256 must be lowercase SHA-256 hex');
    }
    const timestampUrl =
      String(options.timestampUrl ?? env.IMCODES_WINDOWS_SIGNING_TIMESTAMP_URL ?? '').trim() ||
      AZURE_ARTIFACT_SIGNING_TIMESTAMP_URL;
    return {
      mode: 'azure',
      publisherId: AZURE_ARTIFACT_SIGNING_PUBLISHER_ID,
      publisherNames: [...AZURE_ARTIFACT_SIGNING_PUBLISHER_NAMES],
      dlibPath: azureDlibPath,
      metadataPath: azureMetadataPath,
      endpoint: azureEndpoint,
      account: azureAccount,
      profile: azureProfile,
      expectedSha256: rawSha256,
      timestampUrl,
    };
  }

  if (Boolean(thumbprint) !== Boolean(rawSha256)) {
    throw new Error(
      options.pairedPfxErrorMessage ||
      'Windows signing requires both IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT and IMCODES_WINDOWS_SIGNING_CERT_SHA256',
    );
  }
  if (!thumbprint) {
    if (options.requireSigning) {
      throw new Error(
        options.missingSigningErrorMessage ||
        'Windows signing is required (configure Azure Artifact Signing or paired PFX signing credentials)',
      );
    }
    return null;
  }
  if (!WINDOWS_SIGNER_THUMBPRINT_RE.test(thumbprint)) {
    throw new Error('IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT must be a 40-character SHA-1 hex string');
  }
  if (!WINDOWS_SIGNER_SHA256_RE.test(rawSha256)) {
    throw new Error('IMCODES_WINDOWS_SIGNING_CERT_SHA256 must be a 64-character SHA-256 hex string');
  }
  const timestampUrl =
    String(options.timestampUrl ?? env.IMCODES_WINDOWS_SIGNING_TIMESTAMP_URL ?? '').trim() ||
    LEGACY_PFX_TIMESTAMP_URL;
  return {
    mode: 'pfx',
    thumbprint,
    expectedSha256: rawSha256,
    timestampUrl,
  };
}

/**
 * Build PowerShell CLI arguments for `scripts/windows-sign-release-artifact.ps1`.
 */
export function buildWindowsSigningPsArgs({
  mode,
  artifactPath,
  config,
  printSignerSha256 = false,
  verifyExpectedSha256 = false,
}) {
  if (mode !== 'Sign' && mode !== 'Verify') {
    throw new Error(`Unsupported signing PowerShell mode: ${mode}`);
  }
  const args = ['-Mode', mode, '-ArtifactPath', artifactPath];
  if (config.mode === 'azure') {
    args.push('-SigningMode', 'azure', '-ExpectedSignerIdentity', config.publisherId);
    if (mode === 'Sign') {
      args.push('-AzureDlibPath', config.dlibPath);
      if (config.metadataPath) {
        args.push('-AzureMetadataPath', config.metadataPath);
      }
      args.push('-TimestampUrl', config.timestampUrl);
    } else if (verifyExpectedSha256 && config.expectedSha256) {
      args.push('-ExpectedSignerSha256', config.expectedSha256);
    }
  } else {
    if (mode === 'Sign') {
      args.push(
        '-CodeSigningCertificateThumbprint',
        config.thumbprint,
        '-ExpectedSignerSha256',
        config.expectedSha256,
        '-TimestampUrl',
        config.timestampUrl,
      );
    } else {
      args.push('-ExpectedSignerSha256', config.expectedSha256);
    }
  }
  if (printSignerSha256) {
    args.push('-PrintSignerSha256');
  }
  return args;
}

/**
 * Extract the verified lowercase 64-hex leaf SHA-256 emitted by `-PrintSignerSha256`.
 */
export function parsePrintedSignerSha256(output) {
  const text = String(output ?? '');
  const match = /IMCODES_ACTUAL_SIGNER_SHA256=([a-f0-9]{64})/i.exec(text);
  if (!match) {
    throw new Error('Failed to parse IMCODES_ACTUAL_SIGNER_SHA256 from Windows signing output');
  }
  return match[1].toLowerCase();
}

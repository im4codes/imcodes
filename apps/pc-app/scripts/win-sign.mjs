import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  AZURE_ARTIFACT_SIGNING_PUBLISHER_NAMES,
  buildWindowsSigningPsArgs,
  LEGACY_PFX_TIMESTAMP_URL,
  resolveWindowsPowerShellPath,
  resolveWindowsSigningConfig as resolveSharedWindowsSigningConfig,
} from '../../../scripts/windows-signing-config.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, '..', '..', '..');
export const WINDOWS_SIGN_SCRIPT = join(REPO_ROOT, 'scripts', 'windows-sign-release-artifact.ps1');
export { AZURE_ARTIFACT_SIGNING_PUBLISHER_NAMES };

/**
 * Resolve Windows release signing configuration from environment variables.
 * Supports Azure Artifact Signing and paired PFX thumbprint + SHA-256 certificate pin (`windows-sign-release-artifact.ps1`).
 */
export function resolveWindowsSigningConfig(env = process.env) {
  const requireSigning = env.IMCODES_PC_APP_REQUIRE_SIGNING === '1';
  const resolved = resolveSharedWindowsSigningConfig(env, {
    requireSigning,
    pairedPfxErrorMessage:
      'Windows pc-app signing requires both IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT and IMCODES_WINDOWS_SIGNING_CERT_SHA256',
    missingSigningErrorMessage:
      'IMCODES_PC_APP_REQUIRE_SIGNING=1 requires Azure Artifact Signing or paired IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT and IMCODES_WINDOWS_SIGNING_CERT_SHA256',
  });
  if (!resolved) {
    return {
      configured: false,
      mode: null,
      thumbprint: '',
      sha256: '',
      timestampUrl: env.IMCODES_WINDOWS_SIGNING_TIMESTAMP_URL?.trim() || LEGACY_PFX_TIMESTAMP_URL,
      config: null,
    };
  }
  return {
    configured: true,
    mode: resolved.mode,
    thumbprint: resolved.mode === 'pfx' ? resolved.thumbprint : '',
    sha256: resolved.expectedSha256 ?? '',
    timestampUrl: resolved.timestampUrl,
    ...(resolved.mode === 'azure'
      ? { publisherId: resolved.publisherId, publisherNames: resolved.publisherNames }
      : {}),
    config: resolved,
  };
}

/**
 * Custom electron-builder Windows signing hook delegating to `scripts/windows-sign-release-artifact.ps1`.
 */
export async function runWindowsSign(configuration, deps = {}) {
  const env = deps.env ?? process.env;
  const execFn = deps.execFileSync ?? execFileSync;
  const signScriptPath = deps.signScriptPath ?? WINDOWS_SIGN_SCRIPT;
  const artifactPath = configuration?.path;
  if (typeof artifactPath !== 'string' || artifactPath.trim().length === 0) {
    throw new Error('Windows signing configuration requires configuration.path');
  }

  const signing = resolveWindowsSigningConfig(env);
  if (!signing.configured || !signing.config) {
    process.stdout.write(`[pc-app winSign] skipping Authenticode signing for ${artifactPath} (signing env not configured)\n`);
    return { skipped: true, signed: false, path: artifactPath };
  }

  const powershell = resolveWindowsPowerShellPath(env);
  execFn(
    powershell,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      signScriptPath,
      ...buildWindowsSigningPsArgs({
        mode: 'Sign',
        artifactPath,
        config: signing.config,
      }),
    ],
    { env, stdio: 'inherit' },
  );
  return { skipped: false, signed: true, path: artifactPath };
}

export default async function winSign(configuration) {
  return runWindowsSign(configuration);
}

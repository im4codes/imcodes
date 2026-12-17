#!/usr/bin/env node
/**
 * Compute deterministic SHA-256 hash over controlled-node, compat, edge-node,
 * remote-desktop worker, and desktop-installer build inputs.
 *
 * Strictly excludes `web/`, `server/`, `landing/`, `apps/`, `docs/`, `test/`,
 * and `*.test.*` / `*.spec.*` files so pure frontend/server/test/doc changes
 * do not trigger full native controlled-node recompilation/signing/notarization.
 *
 * Usage:
 *   node scripts/controlled-node-inputs-hash.mjs
 *   node scripts/controlled-node-inputs-hash.mjs --compare-url https://dl.im.codes/dev/meta/controlled-node-meta.json
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, '..');
export const DEFAULT_CONTROLLED_NODE_META_URL = 'https://dl.im.codes/master/meta/controlled-node-meta.json';

export const CONTROLLED_NODE_INPUT_DIRS = Object.freeze([
  'src',
  'shared',
  'native',
  'crates',
  'edge-node',
  'config',
  'bin',
  '.github/actions/build-aidesk-ui',
  '.github/actions/build-controlled-node-compat',
  '.github/actions/setup-azure-artifact-signing',
  '.github/actions/cleanup-azure-artifact-signing',
]);

export const CONTROLLED_NODE_INPUT_FILES = Object.freeze([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'Cargo.toml',
  'Cargo.lock',
  '.cargo/config.toml',
  '.github/workflows/ci.yml',
  'LICENSE',
  'COMMERCIAL-LICENSE.md',
  'THIRD_PARTY_NOTICES.md',
  'scripts/aidesk-icon.mjs',
  'scripts/aidesk-ui-artifact.mjs',
  'scripts/build-aidesk-app.mjs',
  'scripts/build-daemon-runtime.mjs',
  'scripts/build-edge-node.mjs',
  'scripts/build-linux-installer.mjs',
  'scripts/build-macos-bundled-tmux.mjs',
  'scripts/build-macos-installer.mjs',
  'scripts/build-macos-legacy-open-computer-use.mjs',
  'scripts/build-macos-remote-desktop-release.mjs',
  'scripts/build-manifest.mjs',
  'scripts/build-node-compat-exe.mjs',
  'scripts/build-node-exe.mjs',
  'scripts/build-windows-installer.mjs',
  'scripts/check-node-exe-deps.mjs',
  'scripts/ci-apt-hardening.sh',
  'scripts/ci-npm-ci.sh',
  'scripts/ci-retry.sh',
  'scripts/controlled-node-abi.mjs',
  'scripts/controlled-node-edge-targets.mjs',
  'scripts/controlled-node-image-bundle.mjs',
  'scripts/copy-computer-use-helper.mjs',
  'scripts/copy-edge-helper.mjs',
  'scripts/copy-worker-bootstraps.mjs',
  'scripts/daemon-runtime-artifacts.mjs',
  'scripts/desktop-installer-shared.mjs',
  'scripts/desktop-release-manifest.mjs',
  'scripts/esbuild-raw-text-plugin.mjs',
  'scripts/fetch-webview2-sdk.mjs',
  'scripts/generate-controlled-node-manifest.mjs',
  'scripts/generate-macos-libwebrtc-notices.py',
  'scripts/generate-remote-desktop-brand-asset.mjs',
  'scripts/install-chromium-llvm-host-toolchain.mjs',
  'scripts/install-libwebrtc-sdk.mjs',
  'scripts/libwebrtc-sdk-artifacts.mjs',
  'scripts/libwebrtc-sdk-targets.mjs',
  'scripts/macos-release-signing.mjs',
  'scripts/macos-remote-desktop-build.mjs',
  'scripts/macos-remote-desktop-release-guard.ts',
  'scripts/mark-bin-executable.mjs',
  'scripts/module-entry.mjs',
  'scripts/node-exe-artifacts.mjs',
  'scripts/promote-libwebrtc-sdk.mjs',
  'scripts/publish-controlled-node-r2.mjs',
  'scripts/remote-desktop-worker-artifacts.mjs',
  'scripts/resolve-libwebrtc-sdk-release.mjs',
  'scripts/resolve-linked-imcodes-root.mjs',
  'scripts/resolve-windows-driver-kit.ps1',
  'scripts/resolve-windows-native-cache-identity.ps1',
  'scripts/restore-package-json-after-pack.mjs',
  'scripts/strip-onnxruntime-gpu.mjs',
  'scripts/sharp-pack-stage.mjs',
  'scripts/sync-edge-local-panel-assets.mjs',
  'scripts/windows-libwebrtc-sdk-archive.ps1',
  'scripts/windows-sign-release-artifact.ps1',
  'scripts/windows-signing-config.mjs',
  'scripts/windows-zip-archive.ps1',
]);

const IGNORED_DIR_NAMES = new Set([
  'node_modules',
  '.build',
  '.cargo',
  '.git',
  '__tests__',
  'coverage',
  'dist',
  'dist-controlled-node-release',
  'dist-node-exe',
  'release',
  'target',
  'test',
  'tests',
]);
const IGNORED_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db']);
const TEST_FILE_RE = /\.(?:test|spec)\.[^/]+$/i;

/**
 * Strictly server/web/desktop-shell-only `shared/*.ts` modules with zero runtime or direct
 * controlled-node references. Never exclude `.h`/`.json` assets or modules used directly/transitively
 * at runtime by controlled-node, edge, native, or packaging scripts.
 */
export const CONTROLLED_NODE_EXCLUDED_SHARED_FILES = new Set([
  'shared/app-content-security-policy.ts',
  'shared/auth-error-codes.ts',
  'shared/auth-token-types.ts',
  'shared/client-downloads.ts',
  'shared/context-model-defaults.ts',
  'shared/cookie-names.ts',
  'shared/core-lane-status.ts',
  'shared/daemon-auth.ts',
  'shared/daemon-stats.ts',
  'shared/email-auth.ts',
  'shared/enterprise-contract.ts',
  'shared/html-preview.ts',
  'shared/live-activity.ts',
  'shared/machine-group-invalidation.ts',
  'shared/mcp-tool-surface-budget.ts',
  'shared/memory-retention.ts',
  'shared/oauth-config.ts',
  'shared/p2p-workflow-library.ts',
  'shared/p2p-workflow-projection.ts',
  'shared/p2p-workflow-prompt.ts',
  'shared/p2p-workflow-redaction.ts',
  'shared/passkey-desktop.ts',
  'shared/password-rules.ts',
  'shared/pc-voice-global.ts',
  'shared/postgres-json-safe.ts',
  'shared/provider-config-import.ts',
  'shared/remote-desktop-app.ts',
  'shared/remote-voice.ts',
  'shared/resource-events.ts',
  'shared/self-learning.ts',
  'shared/server-icon-label.ts',
  'shared/server-url.ts',
  'shared/synced-preference.ts',
  'shared/theme.ts',
  'shared/third-party-notices.ts',
  'shared/transport-queue-reducer.ts',
  'shared/tts-config.ts',
  'shared/user-status.ts',
  'shared/voice-recognition.ts',
  'shared/webrtc-connectivity.ts',
  'shared/workspace-aggregate.ts',
]);
const SHA256_RE = /^[0-9a-f]{64}$/i;
const COMMIT_RE = /^[0-9a-f]{40}$/i;
const VERSION_RE = /^[0-9]+(?:\.[0-9]+){1,3}(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;
const SAFE_BUNDLE_FILENAME_RE = /^[A-Za-z0-9._-]+\.tar\.gz$/;

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function walkDirFiles(absRoot, relDir, out) {
  const absDir = join(absRoot, relDir);
  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
    return;
  }
  const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIR_NAMES.has(entry.name)) continue;
      walkDirFiles(absRoot, `${relDir}/${entry.name}`, out);
    } else if (entry.isFile()) {
      if (IGNORED_FILE_NAMES.has(entry.name)) continue;
      if (TEST_FILE_RE.test(entry.name)) continue;
      const relPath = `${relDir}/${entry.name}`;
      if (CONTROLLED_NODE_EXCLUDED_SHARED_FILES.has(relPath)) continue;
      out.push(relPath);
    }
  }
}

/**
 * Collect and lexicographically sort all controlled-node build input paths (POSIX relative).
 */
export function collectControlledNodeInputFiles(repoRoot = REPO_ROOT) {
  const absRoot = resolve(repoRoot);
  const files = [];
  for (const relDir of CONTROLLED_NODE_INPUT_DIRS) {
    walkDirFiles(absRoot, relDir, files);
  }
  for (const relFile of CONTROLLED_NODE_INPUT_FILES) {
    const absFile = join(absRoot, relFile);
    if (existsSync(absFile) && statSync(absFile).isFile()) {
      files.push(relFile);
    }
  }
  return [...new Set(files)].sort(compareAscii);
}

/**
 * Compute deterministic 64-hex SHA-256 over all controlled-node build input paths and contents.
 */
export function computeControlledNodeInputsHash({ repoRoot = REPO_ROOT } = {}) {
  const absRoot = resolve(repoRoot);
  const files = collectControlledNodeInputFiles(absRoot);
  if (files.length === 0) {
    throw new Error(`No controlled-node inputs found under ${absRoot}`);
  }
  const hash = createHash('sha256');
  for (const relPath of files) {
    const content = readFileSync(join(absRoot, relPath));
    hash.update(relPath, 'utf8');
    hash.update('\0');
    hash.update(String(content.length), 'utf8');
    hash.update('\0');
    hash.update(content);
    hash.update('\0');
  }
  return hash.digest('hex');
}

function emptyCompareFailOpen(localHash) {
  return {
    changed: true,
    localHash,
    remoteHash: null,
    remoteVersion: null,
    remoteSourceCommit: null,
    remoteBundleFilename: null,
    remoteBundleSha256: null,
    remoteBundleSizeBytes: null,
    remoteBundleUrl: null,
  };
}

/**
 * Compare local controlled-node input hash against a remote `controlled-node-meta.json`.
 * Fails open (`changed: true`) when metadata is missing, unreachable, malformed, or incomplete.
 */
export async function compareControlledNodeInputsHash({
  repoRoot = REPO_ROOT,
  compareUrl = DEFAULT_CONTROLLED_NODE_META_URL,
  fetchFn = fetch,
  timeoutMs = 5_000,
} = {}) {
  const localHash = computeControlledNodeInputsHash({ repoRoot });
  const trimmedUrl = typeof compareUrl === 'string' ? compareUrl.trim() : '';
  if (!trimmedUrl) {
    return emptyCompareFailOpen(localHash);
  }
  try {
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const response = await fetchFn(trimmedUrl, signal ? { signal } : undefined);
    if (!response || !response.ok) {
      return emptyCompareFailOpen(localHash);
    }
    const body = await response.json();
    if (!body || body.schemaVersion !== 1) {
      return emptyCompareFailOpen(localHash);
    }
    const rawHash = typeof body.inputHash === 'string' ? body.inputHash.trim() : '';
    const rawVersion = typeof body.version === 'string' ? body.version.trim() : '';
    const rawCommit = typeof body.sourceCommit === 'string' ? body.sourceCommit.trim() : '';
    const rawBundleFilename = typeof body.bundleFilename === 'string' ? body.bundleFilename.trim() : '';
    const rawBundleSha256 = typeof body.bundleSha256 === 'string' ? body.bundleSha256.trim() : '';
    const bundleSizeBytes = body.bundleSizeBytes;

    if (
      !SHA256_RE.test(rawHash)
      || !VERSION_RE.test(rawVersion)
      || !COMMIT_RE.test(rawCommit)
      || !SAFE_BUNDLE_FILENAME_RE.test(rawBundleFilename)
      || rawBundleFilename.includes('..')
      || !SHA256_RE.test(rawBundleSha256)
      || !Number.isSafeInteger(bundleSizeBytes)
      || bundleSizeBytes <= 0
    ) {
      return emptyCompareFailOpen(localHash);
    }

    const remoteHash = rawHash.toLowerCase();
    const remoteSourceCommit = rawCommit.toLowerCase();
    const remoteBundleSha256 = rawBundleSha256.toLowerCase();
    const remoteBundleUrl = new URL(rawBundleFilename, trimmedUrl).toString();

    return {
      changed: remoteHash !== localHash,
      localHash,
      remoteHash,
      remoteVersion: rawVersion,
      remoteSourceCommit,
      remoteBundleFilename: rawBundleFilename,
      remoteBundleSha256,
      remoteBundleSizeBytes: bundleSizeBytes,
      remoteBundleUrl,
    };
  } catch {
    return emptyCompareFailOpen(localHash);
  }
}

export function parseControlledNodeInputsHashArgs(argv = process.argv.slice(2)) {
  const opts = {
    repoRoot: REPO_ROOT,
    compareUrl: '',
    timeoutMs: 5_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--compare-url' && i + 1 < argv.length) {
      opts.compareUrl = String(argv[++i]).trim();
    } else if (arg === '--repo-root' && argv[i + 1]) {
      opts.repoRoot = resolve(argv[++i]);
    } else if (arg === '--timeout-ms' && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --timeout-ms value: ${argv[i]}`);
      }
      opts.timeoutMs = parsed;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseControlledNodeInputsHashArgs();
  if (opts.compareUrl !== '' || process.argv.includes('--compare-url')) {
    const result = await compareControlledNodeInputsHash({
      repoRoot: opts.repoRoot,
      compareUrl: opts.compareUrl,
      timeoutMs: opts.timeoutMs,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  const hash = computeControlledNodeInputsHash({ repoRoot: opts.repoRoot });
  process.stdout.write(`${hash}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

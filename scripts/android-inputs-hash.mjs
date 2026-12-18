#!/usr/bin/env node
/**
 * Compute deterministic SHA-256 hash over Android APK / AAB build inputs
 * (`web/src/**`, `web/public/**`, `web/scripts/**`, `web/plugins/**`,
 * `web/patches/**`, `web/android/**` excluding generated/build artifacts,
 * `shared/**`, and relevant manifests), plus optional compile-time seed
 * (`IMCODES_LOCALE_DEFAULT_SERVERS`).
 *
 * Strictly excludes `web/test/**`, `web/e2e/**`, `web/docs/**`, `src/`,
 * `server/`, `landing/`, `apps/`, `docs/`, `crates/`, `native/`, `test/`,
 * and `*.test.*` / `*.spec.*` files.
 *
 * Usage:
 *   node scripts/android-inputs-hash.mjs
 *   node scripts/android-inputs-hash.mjs --compare-url https://dl.im.codes/dev/android/latest.json
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, '..');
export const DEFAULT_ANDROID_LATEST_URL = 'https://dl.im.codes/master/android/latest.json';

export const ANDROID_INPUT_DIRS = Object.freeze([
  'web/src',
  'web/public',
  'web/scripts',
  'web/plugins',
  'web/patches',
  'web/android',
  'shared',
]);

export const ANDROID_INPUT_FILES = Object.freeze([
  'web/index.html',
  'web/package.json',
  'web/package-lock.json',
  'web/tsconfig.json',
  'web/capacitor.config.ts',
  'web/capacitor.config.json',
  'web/vite.config.ts',
  'web/vite.config.mjs',
  'web/vite.config.js',
  'web/vite-plugin-remote-desktop-app.ts',
  'web/enterprise-alias.ts',
  'web/.npmrc',
  'package.json',
  'package-lock.json',
  '.github/workflows/ci.yml',
  'scripts/ci-npm-ci.sh',
  'scripts/ci-retry.sh',
]);

const IGNORED_DIR_NAMES = new Set([
  'node_modules',
  '.build',
  '.gradle',
  '.git',
  '.idea',
  '__tests__',
  'build',
  'coverage',
  'dist',
  'release',
  'test',
  'tests',
]);
const IGNORED_PATH_PREFIXES = [
  'web/android/app/src/main/assets/public/',
  'web/android/app/build/',
  'web/android/.gradle/',
  'web/android/build/',
  'web/plugins/streaming-speech/ios-models/',
  'web/plugins/streaming-speech/models/tokenizer/',
];
const IGNORED_EXACT_PATHS = new Set([
  'web/android/app/google-services.json',
  'web/android/app/release.keystore',
  'web/android/local.properties',
]);
const IGNORED_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db']);
const TEST_OR_IDE_FILE_RE = /\.(?:test|spec)\.[^/]+$|\.iml$/i;
const STAGED_SPEECH_WEIGHT_RE = /^web\/plugins\/streaming-speech\/models\/.*\.(?:onnx|weights|safetensors|part)$/i;

/**
 * Strictly server/daemon/native/desktop-only `shared/*.ts` modules with zero direct or transitive
 * references from Android/web build inputs. Keeps web/mobile modules (such as `shared/live-activity.ts`,
 * `shared/workspace-aggregate.ts`, and `shared/locale-default-servers.ts`) included in the hash.
 */
export const ANDROID_EXCLUDED_SHARED_FILES = new Set([
  'shared/actionable-consumer-scope.ts',
  'shared/agy-native-history.ts',
  'shared/agy-usage.ts',
  'shared/aidesk-app-refresh.ts',
  'shared/aidesk-favicon-generated.ts',
  'shared/aidesk-icon-generated.ts',
  'shared/aidesk-local-ipc.ts',
  'shared/aidesk-local-ui-artifact.ts',
  'shared/aidesk-product.ts',
  'shared/aidesk-ui-log.ts',
  'shared/alias-expand.ts',
  'shared/app-content-security-policy.ts',
  'shared/attachment-mime-file.ts',
  'shared/auth-token-types.ts',
  'shared/automatic-compaction.ts',
  'shared/browser-cdp-config.ts',
  'shared/computer-use.ts',
  'shared/context-freshness.ts',
  'shared/context-model-defaults.ts',
  'shared/context-store-rpc.ts',
  'shared/controlled-node-install.ts',
  'shared/controlled-node-macos-app.ts',
  'shared/core-lane-inbox.ts',
  'shared/core-lane-liveness.ts',
  'shared/core-lane-receipt.ts',
  'shared/cron-interval.ts',
  'shared/cross-project-send.ts',
  'shared/cross-vendor-handoff.ts',
  'shared/daemon-auth.ts',
  'shared/daemon-memory-guard.ts',
  'shared/daemon-r2-package.ts',
  'shared/daemon-runtime-packages.ts',
  'shared/daemon-server-auth.ts',
  'shared/daemon-token-routes.ts',
  'shared/deepseek-harness.ts',
  'shared/delegation-availability.ts',
  'shared/desktop-installer-compatibility.ts',
  'shared/enterprise-delegation.ts',
  'shared/event-loop-backpressure.ts',
  'shared/exec-helper-protocol.ts',
  'shared/hook-authority.ts',
  'shared/hook-session-credential.ts',
  'shared/imcodes-home-env.ts',
  'shared/imcodes-send.ts',
  'shared/legacy-supervision.ts',
  'shared/local-panel-strings.ts',
  'shared/local-panel-window.ts',
  'shared/logging/redact.ts',
  'shared/machine-access-policy.ts',
  'shared/machine-direct-file-transfer.ts',
  'shared/machine-group-invalidation.ts',
  'shared/macos-code-requirement.ts',
  'shared/macos-daemon-launch.ts',
  'shared/macos-fs-delegate.ts',
  'shared/macos-full-disk-access.ts',
  'shared/macos-virtual-display-authority.ts',
  'shared/main-checkout-git-guard.ts',
  'shared/mcp-error-sanitize.ts',
  'shared/mcp-extensions.ts',
  'shared/mcp-tool-discovery.ts',
  'shared/mcp-tool-distribution.ts',
  'shared/mcp-tool-surface-budget.ts',
  'shared/md-ingest.ts',
  'shared/memory-content-hash.ts',
  'shared/memory-counters.ts',
  'shared/memory-defaults.ts',
  'shared/memory-fingerprint.ts',
  'shared/memory-management-context.ts',
  'shared/memory-mcp-contracts.ts',
  'shared/memory-mcp-daemon-rpc.ts',
  'shared/memory-mcp-env.ts',
  'shared/memory-mcp-feature-flags.ts',
  'shared/memory-mcp-server-name.ts',
  'shared/memory-namespace.ts',
  'shared/memory-noise-patterns.ts',
  'shared/memory-project-scope.ts',
  'shared/memory-projection-source-fallback.ts',
  'shared/memory-recall-format.ts',
  'shared/memory-render-kind.ts',
  'shared/memory-render-policy.ts',
  'shared/memory-retention.ts',
  'shared/memory-search-text.ts',
  'shared/memory-telemetry.ts',
  'shared/metrics.ts',
  'shared/muse-mcp.ts',
  'shared/npm-registry.ts',
  'shared/onlyoffice-service.ts',
  'shared/openspec-auto-deliver-combos.ts',
  'shared/openspec-auto-deliver-validation-recommendations.ts',
  'shared/openspec-auto-deliver-validators.ts',
  'shared/openspec-prompt-templates.ts',
  'shared/p2p-execution-marker.ts',
  'shared/p2p-mcp-tools.ts',
  'shared/p2p-participant.ts',
  'shared/p2p-workflow-artifacts.ts',
  'shared/p2p-workflow-compiler.ts',
  'shared/p2p-workflow-logic-evaluator.ts',
  'shared/p2p-workflow-policy.ts',
  'shared/p2p-workflow-projection.ts',
  'shared/p2p-workflow-prompt.ts',
  'shared/p2p-workflow-redaction.ts',
  'shared/participant-turn-tool-policy.ts',
  'shared/passkey-desktop.ts',
  'shared/pi-agent.ts',
  'shared/port-forward.ts',
  'shared/postgres-json-safe.ts',
  'shared/preference-ingest.ts',
  'shared/provider-error-classifier.ts',
  'shared/qr-code.ts',
  'shared/remote-desktop-feature.ts',
  'shared/remote-desktop-native-pins.ts',
  'shared/remote-desktop-qualification.ts',
  'shared/remote-desktop-worker-retention.ts',
  'shared/remote-desktop-worker.ts',
  'shared/request-failure.ts',
  'shared/self-learning.ts',
  'shared/send-command-mode.ts',
  'shared/send-message-id.ts',
  'shared/send-origin.ts',
  'shared/session-close.ts',
  'shared/session-errors.ts',
  'shared/session-hash.ts',
  'shared/session-identity-strip.ts',
  'shared/session-incognito-context.ts',
  'shared/session-model-control.ts',
  'shared/session-resource-lifecycle.ts',
  'shared/session-store-compat.ts',
  'shared/shared-memory-sanitization.ts',
  'shared/skill-envelope.ts',
  'shared/skill-precedence.ts',
  'shared/skill-review-scheduler.ts',
  'shared/skill-review-triggers.ts',
  'shared/supervision-audit-handoff.ts',
  'shared/supervision-audit.ts',
  'shared/supervision-auditor-recovery.ts',
  'shared/supervision-durable-identity.ts',
  'shared/supervision-integration-finalization.ts',
  'shared/supervision-mcp-tools.ts',
  'shared/supervision-participant-authority.ts',
  'shared/supervision-retention.ts',
  'shared/template-prompt-patterns.ts',
  'shared/test-session-guard.ts',
  'shared/third-party-notices.ts',
  'shared/timeline-delivery-telemetry.ts',
  'shared/timeline-payload-budget.ts',
  'shared/transport-identity-scrub.ts',
  'shared/transport-runtime-prompts.ts',
  'shared/turn-service.ts',
  'shared/user-session-text-caps.ts',
  'shared/user-status.ts',
  'shared/welcome-sdk-order.ts',
  'shared/windows-powershell-modules.ts',
  'shared/windows-release-publisher-trust.ts',
  'shared/worker-session-snapshot.ts',
]);
const SHA256_RE = /^[0-9a-f]{64}$/i;

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function shouldSkipPath(relPath) {
  if (IGNORED_EXACT_PATHS.has(relPath)) return true;
  if (ANDROID_EXCLUDED_SHARED_FILES.has(relPath)) return true;
  if (STAGED_SPEECH_WEIGHT_RE.test(relPath)) return true;
  for (const prefix of IGNORED_PATH_PREFIXES) {
    if (relPath === prefix.slice(0, -1) || relPath.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function walkDirFiles(absRoot, relDir, out) {
  if (shouldSkipPath(relDir)) return;
  const absDir = join(absRoot, relDir);
  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
    return;
  }
  const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
  for (const entry of entries) {
    const childRel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (IGNORED_DIR_NAMES.has(entry.name) || shouldSkipPath(childRel)) continue;
      walkDirFiles(absRoot, childRel, out);
    } else if (entry.isFile()) {
      if (IGNORED_FILE_NAMES.has(entry.name) || TEST_OR_IDE_FILE_RE.test(entry.name) || shouldSkipPath(childRel)) {
        continue;
      }
      out.push(childRel);
    }
  }
}

/**
 * Collect and lexicographically sort all Android APK/AAB build input paths (POSIX relative).
 */
export function collectAndroidInputFiles(repoRoot = REPO_ROOT) {
  const absRoot = resolve(repoRoot);
  const files = [];
  for (const relDir of ANDROID_INPUT_DIRS) {
    walkDirFiles(absRoot, relDir, files);
  }
  for (const relFile of ANDROID_INPUT_FILES) {
    const absFile = join(absRoot, relFile);
    if (existsSync(absFile) && statSync(absFile).isFile()) {
      files.push(relFile);
    }
  }
  return [...new Set(files)].sort(compareAscii);
}

/**
 * Compute deterministic 64-hex SHA-256 over all Android build input paths, contents,
 * and optional compile-time seed (e.g. `IMCODES_LOCALE_DEFAULT_SERVERS`).
 */
export function computeAndroidInputsHash({
  repoRoot = REPO_ROOT,
  extraSeed = '',
} = {}) {
  const absRoot = resolve(repoRoot);
  const files = collectAndroidInputFiles(absRoot);
  if (files.length === 0) {
    throw new Error(`No Android build inputs found under ${absRoot}`);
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
  if (typeof extraSeed === 'string' && extraSeed.length > 0) {
    hash.update('__extra_seed__', 'utf8');
    hash.update('\0');
    hash.update(String(Buffer.byteLength(extraSeed, 'utf8')), 'utf8');
    hash.update('\0');
    hash.update(extraSeed, 'utf8');
    hash.update('\0');
  }
  return hash.digest('hex');
}

function emptyCompareFailOpen(localHash) {
  return {
    changed: true,
    localHash,
    remoteHash: null,
    remoteTag: null,
    remoteVersion: null,
  };
}

/**
 * Compare the local Android inputs SHA-256 against a remote `android/latest.json` endpoint.
 * Fails open (`changed: true, remoteHash: null`) when missing, unreachable, or missing `inputHash`.
 */
export async function compareAndroidInputsHash({
  repoRoot = REPO_ROOT,
  extraSeed = '',
  compareUrl = DEFAULT_ANDROID_LATEST_URL,
  fetchFn = fetch,
  timeoutMs = 5_000,
} = {}) {
  const localHash = computeAndroidInputsHash({ repoRoot, extraSeed });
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
    const rawRemote = typeof body?.inputHash === 'string' ? body.inputHash.trim() : '';
    if (!SHA256_RE.test(rawRemote)) {
      return emptyCompareFailOpen(localHash);
    }
    const remoteHash = rawRemote.toLowerCase();
    return {
      changed: remoteHash !== localHash,
      localHash,
      remoteHash,
      remoteTag: typeof body?.tag === 'string' ? body.tag : null,
      remoteVersion: typeof body?.version === 'string' ? body.version : null,
    };
  } catch {
    return emptyCompareFailOpen(localHash);
  }
}

export function parseAndroidInputsHashArgs(argv = process.argv.slice(2)) {
  const opts = {
    repoRoot: REPO_ROOT,
    compareUrl: '',
    extraSeed: '',
    timeoutMs: 5_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--compare-url' && i + 1 < argv.length) {
      opts.compareUrl = String(argv[++i]).trim();
    } else if (arg === '--repo-root' && argv[i + 1]) {
      opts.repoRoot = resolve(argv[++i]);
    } else if (arg === '--extra-seed' && i + 1 < argv.length) {
      opts.extraSeed = String(argv[++i]);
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
  const opts = parseAndroidInputsHashArgs();
  if (opts.compareUrl !== '' || process.argv.includes('--compare-url')) {
    const result = await compareAndroidInputsHash({
      repoRoot: opts.repoRoot,
      extraSeed: opts.extraSeed,
      compareUrl: opts.compareUrl,
      timeoutMs: opts.timeoutMs,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  const hash = computeAndroidInputsHash({
    repoRoot: opts.repoRoot,
    extraSeed: opts.extraSeed,
  });
  process.stdout.write(`${hash}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

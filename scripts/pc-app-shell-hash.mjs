#!/usr/bin/env node
/**
 * Compute deterministic SHA-256 hash over runtime PC App shell inputs only
 * (`apps/pc-app/src/**`, `native/**`, `build/**`, `scripts/**`, manifests, and
 * desktop packaging scripts), excluding tests, web, server, daemon, and docs.
 *
 * Usage:
 *   node scripts/pc-app-shell-hash.mjs
 *   node scripts/pc-app-shell-hash.mjs --compare-url https://dl.im.codes/pc-app/shell-meta.json
 *   node scripts/pc-app-shell-hash.mjs --compare-url https://dl.im.codes/dev/pc-app/shell-meta.json --release-manifest-url https://dl.im.codes/dev/release-artifacts-manifest.json
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import edgeTargets from '../shared/controlled-node-edge-targets.json' with { type: 'json' };
import { CONTROLLED_NODE_ABI_EDGE } from '../shared/controlled-node-abi.ts';
import {
  CONTROLLED_NODE_ARTIFACT_ASSETS,
  CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION,
  controlledNodeReleaseArtifactEntryKey,
} from '../shared/controlled-node-release-manifest.ts';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, '..');
export const DEFAULT_SHELL_META_URL = 'https://dl.im.codes/pc-app/shell-meta.json';

export const PC_APP_SHELL_DIRS = Object.freeze([
  'apps/pc-app/src',
  'apps/pc-app/native',
  'apps/pc-app/build',
  'apps/pc-app/scripts',
  'crates/imcodes-local-automation',
]);

export const PC_APP_SHELL_FILES = Object.freeze([
  '.github/workflows/build-pc-app.yml',
  'apps/pc-app/package.json',
  'apps/pc-app/package-lock.json',
  'apps/pc-app/electron-builder.config.mjs',
  'scripts/build-pc-app.mjs',
  'scripts/build-macos-bundled-tmux.mjs',
  'scripts/macos-release-signing.mjs',
  'scripts/pc-app-shell-hash.mjs',
  'shared/controlled-node-abi-profiles.json',
  'shared/controlled-node-abi.ts',
  'shared/controlled-node-edge-targets.json',
  'shared/controlled-node-macos-app.json',
  'shared/controlled-node-release-manifest.ts',
  'shared/daemon-r2-package.ts',
  'shared/installer-endpoints.json',
  'shared/local-automation.ts',
  'shared/locale-default-servers.ts',
  'shared/opencode-cli.ts',
  'shared/pc-screen-capture.ts',
  'shared/proximity-unlock-proof.ts',
]);

const IGNORED_DIR_NAMES = new Set(['node_modules', '.build', 'dist', 'release', 'target', 'test', '.git']);
const IGNORED_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db']);

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export const PC_APP_BUNDLED_ARTIFACT_KEYS = Object.freeze([
  controlledNodeReleaseArtifactEntryKey({
    asset: CONTROLLED_NODE_ARTIFACT_ASSETS.NODE,
    os: edgeTargets.WIN_X64.os,
    arch: edgeTargets.WIN_X64.arch,
    abiProfile: CONTROLLED_NODE_ABI_EDGE,
  }),
  controlledNodeReleaseArtifactEntryKey({
    asset: CONTROLLED_NODE_ARTIFACT_ASSETS.NODE_MACOS_APP,
    os: edgeTargets.MACOS.os,
    arch: edgeTargets.MACOS.arch,
    abiProfile: CONTROLLED_NODE_ABI_EDGE,
  }),
  controlledNodeReleaseArtifactEntryKey({
    asset: CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME,
    os: edgeTargets.WIN_X64.os,
    arch: edgeTargets.WIN_X64.arch,
  }),
  controlledNodeReleaseArtifactEntryKey({
    asset: CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME,
    os: edgeTargets.MACOS.os,
    arch: edgeTargets.LINUX_ARM64.arch,
  }),
  controlledNodeReleaseArtifactEntryKey({
    asset: CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME,
    os: edgeTargets.MACOS.os,
    arch: edgeTargets.LINUX_X64.arch,
  }),
].sort(compareAscii));

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function normalizeSha256Hex(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return SHA256_HEX_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

/**
 * Compute deterministic SHA-256 over the 5 R2 artifacts bundled into PC App
 * (Windows/macOS controlled-node edge + daemon-runtime bundles). Returns null
 * when the manifest is malformed or missing any required entry so callers fail open.
 */
export function computeBundledArtifactsHash(manifest) {
  if (
    !manifest
    || typeof manifest !== 'object'
    || Array.isArray(manifest)
    || manifest.schemaVersion !== CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION
    || !manifest.artifacts
    || typeof manifest.artifacts !== 'object'
    || Array.isArray(manifest.artifacts)
  ) {
    return null;
  }
  const hash = createHash('sha256');
  for (const key of PC_APP_BUNDLED_ARTIFACT_KEYS) {
    const entry = manifest.artifacts[key];
    const sha256 = normalizeSha256Hex(entry?.sha256);
    if (!sha256) return null;
    hash.update(key, 'utf8');
    hash.update('\0');
    hash.update(sha256, 'utf8');
    hash.update('\0');
  }
  return hash.digest('hex');
}

async function fetchJsonWithTimeout(fetchFn, url, timeoutMs) {
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
  const response = await fetchFn(url, signal ? { signal } : undefined);
  if (!response || !response.ok) return null;
  return response.json();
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
      out.push(`${relDir}/${entry.name}`);
    }
  }
}

/**
 * Collect and lexicographically sort all runtime PC App shell file paths (POSIX relative).
 */
export function collectPcAppShellFiles(repoRoot = REPO_ROOT) {
  const absRoot = resolve(repoRoot);
  const files = [];
  for (const relDir of PC_APP_SHELL_DIRS) {
    walkDirFiles(absRoot, relDir, files);
  }
  for (const relFile of PC_APP_SHELL_FILES) {
    const absFile = join(absRoot, relFile);
    if (existsSync(absFile) && statSync(absFile).isFile()) {
      files.push(relFile);
    }
  }
  return [...new Set(files)].sort(compareAscii);
}

/**
 * Compute deterministic 64-hex SHA-256 over all runtime PC App shell paths and contents.
 */
export function computePcAppShellHash({ repoRoot = REPO_ROOT } = {}) {
  const absRoot = resolve(repoRoot);
  const files = collectPcAppShellFiles(absRoot);
  if (files.length === 0) {
    throw new Error(`No PC App shell inputs found under ${absRoot}`);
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

/**
 * Compare the local shell SHA-256 (and optionally R2 bundled edge/daemon-runtime
 * artifact hashes) against remote `shell-meta.json` (and `release-artifacts-manifest.json`).
 * Fails open (`changed: true`) when remote metadata is missing, unreachable, or
 * invalid so initial publishes and transient errors never block releases.
 */
export async function comparePcAppShellHash({
  repoRoot = REPO_ROOT,
  compareUrl = DEFAULT_SHELL_META_URL,
  releaseManifestUrl = '',
  writeManifestPath = '',
  fetchFn = fetch,
  timeoutMs = 10_000,
} = {}) {
  const localHash = computePcAppShellHash({ repoRoot });
  const trimmedUrl = typeof compareUrl === 'string' ? compareUrl.trim() : '';
  const trimmedManifestUrl = typeof releaseManifestUrl === 'string' ? releaseManifestUrl.trim() : '';
  const trimmedWriteManifestPath = typeof writeManifestPath === 'string' ? writeManifestPath.trim() : '';
  const withBundledFields = (base, bundledArtifactsHash, remoteBundledArtifactsHash) => (
    trimmedManifestUrl
      ? { ...base, bundledArtifactsHash, remoteBundledArtifactsHash }
      : base
  );

  let bundledArtifactsHash = null;
  if (trimmedManifestUrl) {
    try {
      const manifestBody = await fetchJsonWithTimeout(fetchFn, trimmedManifestUrl, timeoutMs);
      bundledArtifactsHash = computeBundledArtifactsHash(manifestBody);
      if (bundledArtifactsHash && trimmedWriteManifestPath) {
        const absManifestOut = resolve(trimmedWriteManifestPath);
        mkdirSync(dirname(absManifestOut), { recursive: true });
        writeFileSync(absManifestOut, `${JSON.stringify(manifestBody, null, 2)}\n`, 'utf8');
      }
    } catch {
      bundledArtifactsHash = null;
    }
  }

  if (!trimmedUrl) {
    return withBundledFields(
      { changed: true, localHash, remoteHash: null },
      bundledArtifactsHash,
      null,
    );
  }
  try {
    const body = await fetchJsonWithTimeout(fetchFn, trimmedUrl, timeoutMs);
    const remoteHash = normalizeSha256Hex(body?.shellSha256);
    const remoteBundledArtifactsHash = normalizeSha256Hex(body?.bundledArtifactsSha256);
    if (!remoteHash) {
      return withBundledFields(
        { changed: true, localHash, remoteHash: null },
        bundledArtifactsHash,
        remoteBundledArtifactsHash,
      );
    }
    if (trimmedManifestUrl) {
      const changed = remoteHash !== localHash
        || !bundledArtifactsHash
        || !remoteBundledArtifactsHash
        || remoteBundledArtifactsHash !== bundledArtifactsHash;
      return withBundledFields(
        { changed, localHash, remoteHash },
        bundledArtifactsHash,
        remoteBundledArtifactsHash,
      );
    }
    return {
      changed: remoteHash !== localHash,
      localHash,
      remoteHash,
    };
  } catch {
    return withBundledFields(
      { changed: true, localHash, remoteHash: null },
      bundledArtifactsHash,
      null,
    );
  }
}

export function parsePcAppShellHashArgs(argv = process.argv.slice(2)) {
  const opts = {
    repoRoot: REPO_ROOT,
    compareUrl: '',
    releaseManifestUrl: '',
    writeManifest: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--compare-url' && argv[i + 1]) {
      opts.compareUrl = String(argv[++i]).trim();
    } else if (arg === '--release-manifest-url' && argv[i + 1]) {
      opts.releaseManifestUrl = String(argv[++i]).trim();
    } else if (arg === '--write-manifest' && argv[i + 1]) {
      opts.writeManifest = resolve(argv[++i]);
    } else if (arg === '--repo-root' && argv[i + 1]) {
      opts.repoRoot = resolve(argv[++i]);
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parsePcAppShellHashArgs();
  if (opts.compareUrl || opts.releaseManifestUrl) {
    const result = await comparePcAppShellHash({
      repoRoot: opts.repoRoot,
      compareUrl: opts.compareUrl,
      releaseManifestUrl: opts.releaseManifestUrl,
      writeManifestPath: opts.writeManifest,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  const hash = computePcAppShellHash({ repoRoot: opts.repoRoot });
  process.stdout.write(`${hash}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

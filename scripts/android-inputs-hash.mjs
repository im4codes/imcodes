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
];
const IGNORED_EXACT_PATHS = new Set([
  'web/android/app/google-services.json',
  'web/android/app/release.keystore',
  'web/android/local.properties',
]);
const IGNORED_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db']);
const TEST_OR_IDE_FILE_RE = /\.(?:test|spec)\.[^/]+$|\.iml$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function shouldSkipPath(relPath) {
  if (IGNORED_EXACT_PATHS.has(relPath)) return true;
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

#!/usr/bin/env node
/**
 * Copy platform `imcodes-edge` PTY helper binaries into `dist/edge-helper/`
 * so standard `npm install` / packaged daemon builds ship a working `--pty-host`.
 *
 * Source precedence:
 *   1. IMCODES_EDGE_HELPER_SOURCE (directory of CI artifacts or single executable)
 *   2. dist-edge-helpers/ or server/controlled-node-artifacts/
 *   3. Local Cargo build output (`target/release/` or `target/debug/`) for the host platform
 *
 * Missing helpers warn cleanly for local JS-only dev unless IMCODES_REQUIRE_EDGE_HELPER=1
 * (set in CI release packaging).
 */
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const root = resolve(scriptDir, '..');
const requireHelper = process.env.IMCODES_REQUIRE_EDGE_HELPER === '1'
  || process.env.IMCODES_REQUIRE_EDGE_HELPER === 'true';

const TARGETS = [
  { platformKey: 'linux-x64', artifactName: 'imcodes-edge-linux', binName: 'imcodes-edge' },
  { platformKey: 'linux-arm64', artifactName: 'imcodes-edge-linux-arm64', binName: 'imcodes-edge' },
  { platformKey: 'linux-armv7', artifactName: 'imcodes-edge-linux-armv7', binName: 'imcodes-edge' },
  { platformKey: 'darwin-universal', artifactName: 'imcodes-edge-macos', binName: 'imcodes-edge' },
  { platformKey: 'win32-x64', artifactName: 'imcodes-edge.exe', binName: 'imcodes-edge.exe' },
];

function hostPlatformKey() {
  if (process.platform === 'darwin') return 'darwin-universal';
  if (process.platform === 'win32') return 'win32-x64';
  if (process.arch === 'arm64') return 'linux-arm64';
  if (process.arch === 'arm') return 'linux-armv7';
  return 'linux-x64';
}

function isRegularFile(filePath) {
  try {
    if (!existsSync(filePath)) return false;
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0) return false;
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findArtifactForTarget(target, sourceRoots) {
  for (const src of sourceRoots) {
    if (isRegularFile(src)) {
      if (target.platformKey === hostPlatformKey()) return src;
      continue;
    }
    const candidates = [
      join(src, target.artifactName),
      join(src, target.platformKey, target.binName),
      join(src, target.binName),
    ];
    for (const candidate of candidates) {
      if (isRegularFile(candidate)) return candidate;
    }
  }
  return null;
}

const explicitSource = process.env.IMCODES_EDGE_HELPER_SOURCE?.trim();
const sourceRoots = [
  ...(explicitSource ? [resolve(explicitSource)] : []),
  join(root, 'dist-edge-helpers'),
  join(root, 'server', 'controlled-node-artifacts'),
];
const localCargoBinName = process.platform === 'win32' ? 'imcodes-edge.exe' : 'imcodes-edge';
const localCargoRelease = join(root, 'target', 'release', localCargoBinName);
const localCargoDebug = join(root, 'target', 'debug', localCargoBinName);

const explicitDest = process.env.IMCODES_EDGE_HELPER_DEST?.trim();
const destRoot = explicitDest ? resolve(explicitDest) : join(root, 'dist', 'edge-helper');
rmSync(destRoot, { recursive: true, force: true });

let copiedCount = 0;
const missingTargets = [];
for (const target of TARGETS) {
  let sourceFile = findArtifactForTarget(target, sourceRoots);
  if (!sourceFile && target.platformKey === hostPlatformKey()) {
    if (isRegularFile(localCargoRelease)) sourceFile = localCargoRelease;
    else if (isRegularFile(localCargoDebug)) sourceFile = localCargoDebug;
  }
  if (!sourceFile) {
    missingTargets.push(target.platformKey);
    continue;
  }
  const destDir = join(destRoot, target.platformKey);
  mkdirSync(destDir, { recursive: true });
  const destFile = join(destDir, target.binName);
  copyFileSync(sourceFile, destFile);
  if (process.platform !== 'win32') {
    chmodSync(destFile, 0o755);
  }
  copiedCount += 1;
}

if (copiedCount === 0 || (requireHelper && missingTargets.length > 0)) {
  const msg = `copy-edge-helper: missing helper(s) for [${missingTargets.join(', ')}] (copied=${copiedCount}); set IMCODES_EDGE_HELPER_SOURCE or build imcodes-edge`;
  if (requireHelper) throw new Error(msg);
  console.warn(`${msg} (skipping)`);
} else {
  console.log(`copy-edge-helper: copied ${copiedCount} target(s) -> ${destRoot}${missingTargets.length ? ` (skipped: ${missingTargets.join(', ')})` : ''}`);
}

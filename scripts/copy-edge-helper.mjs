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
import edgeTargets from '../shared/controlled-node-edge-targets.json' with { type: 'json' };

const __filename = fileURLToPath(import.meta.url);
const scriptDir = dirname(__filename);
const root = resolve(scriptDir, '..');
const requireHelper = process.env.IMCODES_REQUIRE_EDGE_HELPER === '1'
  || process.env.IMCODES_REQUIRE_EDGE_HELPER === 'true';

export const TARGETS = Object.values(edgeTargets).map((entry) => ({
  platformKey: entry.platformKey,
  artifactName: entry.fileName,
  binName: entry.binName,
}));

export function hostPlatformKey(platform = process.platform, arch = process.arch) {
  return Object.values(edgeTargets).find(
    (entry) => entry.nodePlatform === platform && entry.nodeArches.includes(arch),
  )?.platformKey ?? edgeTargets.LINUX_X64.platformKey;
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

export function findArtifactForTarget(target, sourceRoots, hostKey = hostPlatformKey()) {
  const allowBareBinName = target.platformKey === hostKey;
  for (const src of sourceRoots) {
    if (isRegularFile(src)) {
      if (allowBareBinName) return src;
      continue;
    }
    const candidates = [
      join(src, target.artifactName),
      join(src, target.platformKey, target.binName),
      ...(allowBareBinName ? [join(src, target.binName)] : []),
    ];
    for (const candidate of candidates) {
      if (isRegularFile(candidate)) return candidate;
    }
  }
  return null;
}

export function copyEdgeHelpers() {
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

  const hostKey = hostPlatformKey();
  let copiedCount = 0;
  const missingTargets = [];
  for (const target of TARGETS) {
    let sourceFile = findArtifactForTarget(target, sourceRoots, hostKey);
    if (!sourceFile && target.platformKey === hostKey) {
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
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  copyEdgeHelpers();
}

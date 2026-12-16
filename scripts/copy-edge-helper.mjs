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
import {
  CONTROLLED_NODE_EDGE_TARGETS as edgeTargets,
  resolveEdgeScriptHostTarget,
} from './controlled-node-edge-targets.mjs';

const __filename = fileURLToPath(import.meta.url);
const scriptDir = dirname(__filename);
const root = resolve(scriptDir, '..');
const requireHelperDefault = process.env.IMCODES_REQUIRE_EDGE_HELPER === '1'
  || process.env.IMCODES_REQUIRE_EDGE_HELPER === 'true';

export const TARGETS = Object.values(edgeTargets).map((entry) => ({
  platformKey: entry.platformKey,
  artifactName: entry.fileName,
  binName: entry.binName,
}));

export function hostPlatformKey(platform = process.platform, arch = process.arch) {
  return resolveEdgeScriptHostTarget(platform, arch)?.platformKey ?? null;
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
  const allowBareBinName = Boolean(hostKey && target.platformKey === hostKey);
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

export function copyEdgeHelpers({
  sourceRoots,
  destRoot,
  hostKey = hostPlatformKey(),
  requireHelper = requireHelperDefault,
  localCargoCandidates,
} = {}) {
  const explicitSource = process.env.IMCODES_EDGE_HELPER_SOURCE?.trim();
  const resolvedSourceRoots = sourceRoots ?? [
    ...(explicitSource ? [resolve(explicitSource)] : []),
    join(root, 'dist-edge-helpers'),
    join(root, 'server', 'controlled-node-artifacts'),
  ];
  const localCargoBinName = hostKey === edgeTargets.WIN_X64.platformKey ? 'imcodes-edge.exe' : 'imcodes-edge';
  const resolvedLocalCargoCandidates = localCargoCandidates ?? [
    join(root, 'target', 'release', localCargoBinName),
    join(root, 'target', 'debug', localCargoBinName),
  ];

  const explicitDest = process.env.IMCODES_EDGE_HELPER_DEST?.trim();
  const resolvedDestRoot = destRoot ?? (explicitDest ? resolve(explicitDest) : join(root, 'dist', 'edge-helper'));
  rmSync(resolvedDestRoot, { recursive: true, force: true });

  let copiedCount = 0;
  const missingTargets = [];
  for (const target of TARGETS) {
    let sourceFile = findArtifactForTarget(target, resolvedSourceRoots, hostKey);
    if (!sourceFile && hostKey && target.platformKey === hostKey) {
      for (const candidate of resolvedLocalCargoCandidates) {
        if (isRegularFile(candidate)) {
          sourceFile = candidate;
          break;
        }
      }
    }
    if (!sourceFile) {
      missingTargets.push(target.platformKey);
      continue;
    }
    const destDir = join(resolvedDestRoot, target.platformKey);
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
    console.log(`copy-edge-helper: copied ${copiedCount} target(s) -> ${resolvedDestRoot}${missingTargets.length ? ` (skipped: ${missingTargets.join(', ')})` : ''}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  copyEdgeHelpers();
}

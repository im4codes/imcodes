#!/usr/bin/env node
/**
 * Package, safely verify, and restore the slim `controlled-node-artifacts` bundle
 * used inside the server Docker image (`installers/` and `daemon-runtime/*.tar.gz|*.zip`
 * are excluded to keep the Docker bundle compact and in parity with `.dockerignore`).
 *
 * Usage:
 *   node scripts/controlled-node-image-bundle.mjs package --artifacts-dir server/controlled-node-artifacts --out controlled-node-image-bundle.tar.gz
 *   node scripts/controlled-node-image-bundle.mjs restore --bundle controlled-node-image-bundle.tar.gz --expected-sha256 <64-hex> --artifacts-dir server/controlled-node-artifacts
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { verifyDaemonRuntimeManifest } from './daemon-runtime-artifacts.mjs';
import { normalizeNodeExeBuildVersion } from './node-exe-artifacts.mjs';

const SHA256_RE = /^[0-9a-f]{64}$/i;
const COMMIT_RE = /^[0-9a-f]{40}$/i;
const DESKTOP_TARGETS = Object.freeze(['linux-x64', 'darwin-arm64', 'darwin-x64', 'win32-x64']);
const DATA_EXTENSIONS = new Set(['.json', '.zip', '.dmg', '.dll', '.cat', '.deb', '.pkg', '.iss', '.ps1', '.cmd', '.txt']);
const BUNDLE_EXCLUDES = Object.freeze([
  '--exclude=installers',
  '--exclude=installers/*',
  '--exclude=windows-transition',
  '--exclude=windows-transition/*',
  '--exclude=daemon-runtime/*.tar.gz',
  '--exclude=daemon-runtime/*.zip',
]);

let cachedIsGnuTar = null;

/**
 * Detect whether `tar` is GNU tar (vs BSD `bsdtar` on macOS).
 */
export function isGnuTar({ versionOutput } = {}) {
  if (typeof versionOutput === 'string') {
    return /\bGNU tar\b/u.test(versionOutput);
  }
  if (cachedIsGnuTar !== null) {
    return cachedIsGnuTar;
  }
  try {
    const out = execFileSync('tar', ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    cachedIsGnuTar = /\bGNU tar\b/u.test(out);
  } catch {
    cachedIsGnuTar = false;
  }
  return cachedIsGnuTar;
}

/**
 * Build `tar` create argv compatible with GNU tar or BSD `tar` (`bsdtar`).
 */
export function buildPackageTarArgs({
  artifactsDir,
  outFile,
  gnuTar = isGnuTar(),
}) {
  const absDir = resolve(artifactsDir);
  const absOut = resolve(outFile);
  const ownerSortArgs = gnuTar
    ? ['--sort=name', '--owner=0', '--group=0', '--numeric-owner']
    : ['--uid', '0', '--gid', '0', '--numeric-owner', '--no-mac-metadata'];
  return [
    ...ownerSortArgs,
    ...BUNDLE_EXCLUDES,
    '-czf',
    absOut,
    '-C',
    absDir,
    '.',
  ];
}

function isDataFile(fileName) {
  if (fileName.endsWith('.tar.gz')) return true;
  const dot = fileName.lastIndexOf('.');
  return dot >= 0 ? DATA_EXTENSIONS.has(fileName.slice(dot).toLowerCase()) : false;
}

export function sha256FileSync(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function restoreExecutableBits(artifactsDir) {
  const root = resolve(artifactsDir);
  if (!existsSync(root)) return;
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile() && !isDataFile(entry.name)) {
        const currentMode = statSync(full).mode & 0o777;
        chmodSync(full, currentMode | 0o111);
      }
    }
  };
  visit(root);
}

/**
 * Validate `tar -tvzf` listing to block symlinks, hardlinks, device nodes,
 * absolute paths, or `..` path traversal BEFORE extracting an external tarball.
 */
export function verifyTarArchiveSafe(bundlePath) {
  const absBundle = resolve(bundlePath);
  const listing = execFileSync('tar', ['-tzf', absBundle], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const paths = listing
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (paths.length === 0) {
    throw new Error(`empty_tar_archive:${absBundle}`);
  }
  for (const entryPath of paths) {
    if (entryPath.startsWith('/')) {
      throw new Error(`unsafe_tar_absolute_path:${entryPath}`);
    }
    const clean = entryPath.replace(/^\.\//u, '');
    const parts = clean.split('/').filter(Boolean);
    if (parts.some((seg) => seg === '..')) {
      throw new Error(`unsafe_tar_traversal:${entryPath}`);
    }
  }

  const verboseListing = execFileSync('tar', ['-tvzf', absBundle], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  for (const rawLine of verboseListing.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const typeChar = line[0];
    if (typeChar !== '-' && typeChar !== 'd') {
      throw new Error(`unsafe_tar_entry_type:${typeChar}:${line}`);
    }
  }
}

export function packageControlledNodeImageBundle({
  artifactsDir = 'server/controlled-node-artifacts',
  outFile = 'controlled-node-image-bundle.tar.gz',
  gnuTar = isGnuTar(),
} = {}) {
  const absDir = resolve(artifactsDir);
  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
    throw new Error(`missing_artifacts_dir:${absDir}`);
  }
  const absOut = resolve(outFile);
  mkdirSync(dirname(absOut), { recursive: true });
  rmSync(absOut, { force: true });

  execFileSync(
    'tar',
    buildPackageTarArgs({ artifactsDir: absDir, outFile: absOut, gnuTar }),
    { stdio: 'pipe' },
  );

  verifyTarArchiveSafe(absOut);
  const sha256 = sha256FileSync(absOut);
  const sizeBytes = statSync(absOut).size;
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    throw new Error(`invalid_bundle_size:${absOut}`);
  }
  return { bundlePath: absOut, sha256, sizeBytes };
}

export function restoreControlledNodeImageBundle({
  bundlePath,
  expectedSha256,
  artifactsDir = 'server/controlled-node-artifacts',
} = {}) {
  const absBundle = resolve(String(bundlePath || ''));
  if (!existsSync(absBundle) || !statSync(absBundle).isFile()) {
    throw new Error(`missing_bundle_file:${absBundle}`);
  }
  const normalizedExpected = typeof expectedSha256 === 'string' ? expectedSha256.trim().toLowerCase() : '';
  if (!SHA256_RE.test(normalizedExpected)) {
    throw new Error('invalid_expected_sha256');
  }
  const actualSha256 = sha256FileSync(absBundle);
  if (actualSha256 !== normalizedExpected) {
    throw new Error(`bundle_sha256_mismatch:expected=${normalizedExpected}:actual=${actualSha256}`);
  }

  verifyTarArchiveSafe(absBundle);

  const absDir = resolve(artifactsDir);
  rmSync(absDir, { recursive: true, force: true });
  mkdirSync(absDir, { recursive: true });

  execFileSync(
    'tar',
    ['--no-same-owner', '--no-same-permissions', '-xzf', absBundle, '-C', absDir],
    { stdio: 'pipe' },
  );
  restoreExecutableBits(absDir);
  return { artifactsDir: absDir, sha256: actualSha256 };
}

function readJsonRegularSync(filePath) {
  if (!existsSync(filePath)) {
    throw new Error(`missing_bundle_manifest:${filePath}`);
  }
  const st = lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`unsafe_bundle_manifest:${filePath}`);
  }
  return {
    json: JSON.parse(readFileSync(filePath, 'utf8')),
    sha256: sha256FileSync(filePath),
    sizeBytes: st.size,
  };
}

function isSafeRelativeManifestPath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.startsWith('/') || relPath.includes('\\') || relPath.includes('\0')) {
    return false;
  }
  const parts = relPath.split('/');
  return parts.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..') && relPath.endsWith('.manifest.json');
}

function isSlimExcludedProvenanceManifestPath(relPath) {
  return relPath.startsWith('installers/');
}

function collectManifestPathsSync(rootDir) {
  const results = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`unsafe_bundle_symlink:${full}`);
      }
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile() && entry.name.endsWith('.manifest.json')) {
        results.push(relative(rootDir, full).replaceAll('\\', '/'));
      }
    }
  };
  visit(rootDir);
  return results.sort();
}

/**
 * Verify a restored slim controlled-node image bundle against expected release
 * version/commit, `release-provenance.json`, `desktop-release*.manifest.json`,
 * `release-artifacts-manifest.json`, and `daemon-runtime/*.manifest.json`
 * (without requiring `installers/` or `daemon-runtime/*.tar.gz|*.zip`).
 */
export async function verifyRestoredControlledNodeBundle({
  artifactsDir = 'server/controlled-node-artifacts',
  expectedVersion,
  expectedCommit,
} = {}) {
  const absDir = resolve(artifactsDir);
  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
    throw new Error(`missing_artifacts_dir:${absDir}`);
  }
  const normalizedVersion = normalizeNodeExeBuildVersion(expectedVersion);
  const normalizedCommit = typeof expectedCommit === 'string' ? expectedCommit.trim().toLowerCase() : '';
  if (!COMMIT_RE.test(normalizedCommit)) {
    throw new Error(`invalid_expected_commit:${expectedCommit}`);
  }
  if (existsSync(join(absDir, 'installers'))) {
    throw new Error('cached bundle must not include installers directory');
  }
  if (existsSync(join(absDir, 'windows-transition'))) {
    throw new Error('cached bundle must not include windows-transition directory');
  }

  const drDir = join(absDir, 'daemon-runtime');
  if (!existsSync(drDir) || !statSync(drDir).isDirectory()) {
    throw new Error(`missing_daemon_runtime_dir:${drDir}`);
  }
  for (const entry of readdirSync(drDir)) {
    if (entry.endsWith('.tar.gz') || entry.endsWith('.zip')) {
      throw new Error(`cached bundle must not include daemon-runtime archive: ${entry}`);
    }
  }

  const { json: prov } = readJsonRegularSync(join(absDir, 'release-provenance.json'));
  if (!prov || prov.schemaVersion !== 1 || prov.sourceCommit !== normalizedCommit || prov.appVersion !== normalizedVersion) {
    throw new Error(`cached release-provenance mismatch: got ${prov?.sourceCommit}@${prov?.appVersion}`);
  }
  if (!Array.isArray(prov.manifestFiles) || prov.manifestFiles.length < 5) {
    throw new Error('cached release-provenance manifestFiles missing or incomplete');
  }
  const provMap = new Map();
  let retainedManifestCount = 0;
  for (const item of prov.manifestFiles) {
    if (!item || typeof item !== 'object' || !isSafeRelativeManifestPath(item.path)
      || typeof item.sha256 !== 'string' || !SHA256_RE.test(item.sha256)) {
      throw new Error(`invalid_provenance_manifest_entry:${item?.path}`);
    }
    if (provMap.has(item.path)) {
      throw new Error(`duplicate_provenance_manifest_entry:${item.path}`);
    }
    if (isSlimExcludedProvenanceManifestPath(item.path)) {
      // Slim image bundles intentionally exclude `installers/`; keep provenance
      // shape/safety validation without requiring excluded sidecar files on disk.
      provMap.set(item.path, item.sha256.toLowerCase());
      continue;
    }
    const targetPath = join(absDir, ...item.path.split('/'));
    if (!existsSync(targetPath)) {
      throw new Error(`missing_provenance_manifest:${item.path}`);
    }
    const st = lstatSync(targetPath);
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new Error(`unsafe_provenance_manifest:${item.path}`);
    }
    const actualSha = sha256FileSync(targetPath);
    if (actualSha !== item.sha256.toLowerCase()) {
      throw new Error(`provenance_manifest_sha256_mismatch:${item.path}`);
    }
    provMap.set(item.path, actualSha);
    retainedManifestCount += 1;
  }
  if (retainedManifestCount < 5) {
    throw new Error('cached release-provenance retained manifestFiles missing or incomplete');
  }
  for (const diskRelPath of collectManifestPathsSync(absDir)) {
    if (diskRelPath === 'desktop-release.manifest.json') continue;
    if (!provMap.has(diskRelPath)) {
      throw new Error(`unrecorded_provenance_manifest:${diskRelPath}`);
    }
  }

  const {
    json: merged,
    sha256: mergedSha256,
    sizeBytes: mergedSizeBytes,
  } = readJsonRegularSync(join(absDir, 'desktop-release.manifest.json'));
  if (!merged || merged.schemaVersion !== 1 || merged.releaseVersion !== normalizedVersion
    || typeof merged.gitSha !== 'string' || merged.gitSha.toLowerCase() !== normalizedCommit
    || !merged.targets || typeof merged.targets !== 'object') {
    throw new Error(`cached desktop-release.manifest.json mismatch: got ${merged?.gitSha}@${merged?.releaseVersion}`);
  }

  const { json: releaseArtifacts } = readJsonRegularSync(join(absDir, 'release-artifacts-manifest.json'));
  if (!releaseArtifacts || releaseArtifacts.schemaVersion !== 1 || releaseArtifacts.version !== normalizedVersion
    || !releaseArtifacts.artifacts || typeof releaseArtifacts.artifacts !== 'object') {
    throw new Error(`cached release-artifacts-manifest.json version mismatch: got ${releaseArtifacts?.version}`);
  }
  const raMerged = releaseArtifacts.artifacts['desktop-release-manifest'];
  if (!raMerged || raMerged.version !== normalizedVersion || raMerged.assetFilename !== 'desktop-release.manifest.json'
    || raMerged.sha256 !== mergedSha256 || raMerged.sizeBytes !== mergedSizeBytes) {
    throw new Error('cached release-artifacts-manifest.json desktop-release-manifest mismatch');
  }

  for (const target of DESKTOP_TARGETS) {
    const [os, arch] = target.split('-');
    const normOs = os === 'win32' ? 'win' : os === 'darwin' ? 'mac' : os;
    const targetFileName = `desktop-release-${target}.manifest.json`;
    const {
      json: perTarget,
      sha256: perTargetSha256,
      sizeBytes: perTargetSizeBytes,
    } = readJsonRegularSync(join(absDir, targetFileName));
    if (!perTarget || perTarget.schemaVersion !== 1 || perTarget.releaseVersion !== normalizedVersion
      || typeof perTarget.gitSha !== 'string' || perTarget.gitSha.toLowerCase() !== normalizedCommit
      || !perTarget.targets?.[target]) {
      throw new Error(`cached ${targetFileName} mismatch`);
    }
    const mergedTarget = merged.targets[target];
    if (!mergedTarget) {
      throw new Error(`cached desktop-release.manifest.json missing target: ${target}`);
    }

    const drManifestName = `daemon-runtime-${target}.manifest.json`;
    const drManifestPath = join(drDir, drManifestName);
    const drManifest = await verifyDaemonRuntimeManifest(drManifestPath, {
      expectedVersion: normalizedVersion,
      expectedOs: os,
      expectedArch: arch,
      expectedCommit: normalizedCommit,
    });
    const drManifestSha256 = sha256FileSync(drManifestPath);
    const drManifestSizeBytes = statSync(drManifestPath).size;

    const drComp = perTarget.targets[target].components?.['daemon-runtime'];
    const mergedDrComp = mergedTarget.components?.['daemon-runtime'];
    for (const comp of [drComp, mergedDrComp]) {
      if (!comp || comp.fileName !== drManifest.artifact.fileName || comp.sha256 !== drManifest.artifact.sha256
        || comp.sizeBytes !== drManifest.artifact.size || comp.version !== drManifest.build.version
        || comp.manifestFileName !== drManifestName || comp.manifestSha256 !== drManifestSha256) {
        throw new Error(`cached daemon-runtime desktop manifest mismatch for ${target}`);
      }
    }

    const raDr = releaseArtifacts.artifacts[`daemon-runtime:${normOs}:${arch}`];
    if (!raDr || raDr.version !== normalizedVersion || raDr.assetFilename !== drManifest.artifact.fileName
      || raDr.sha256 !== drManifest.artifact.sha256 || raDr.sizeBytes !== drManifest.artifact.size) {
      throw new Error(`cached release-artifacts-manifest daemon-runtime entry mismatch for ${target}`);
    }
    const raDrMan = releaseArtifacts.artifacts[`daemon-runtime-manifest:${normOs}:${arch}`];
    if (!raDrMan || raDrMan.version !== normalizedVersion || raDrMan.assetFilename !== drManifestName
      || raDrMan.sha256 !== drManifestSha256 || raDrMan.sizeBytes !== drManifestSizeBytes) {
      throw new Error(`cached release-artifacts-manifest daemon-runtime-manifest entry mismatch for ${target}`);
    }
    const raDesktopMan = releaseArtifacts.artifacts[`desktop-release-manifest:${normOs}:${arch}`];
    if (!raDesktopMan || raDesktopMan.version !== normalizedVersion || raDesktopMan.assetFilename !== targetFileName
      || raDesktopMan.sha256 !== perTargetSha256 || raDesktopMan.sizeBytes !== perTargetSizeBytes) {
      throw new Error(`cached release-artifacts-manifest desktop-release-manifest entry mismatch for ${target}`);
    }
  }

  return {
    artifactsDir: absDir,
    version: normalizedVersion,
    commit: normalizedCommit,
    targets: [...DESKTOP_TARGETS],
  };
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--artifacts-dir' && i + 1 < rest.length) opts.artifactsDir = rest[++i];
    else if (arg === '--out' && i + 1 < rest.length) opts.outFile = rest[++i];
    else if (arg === '--bundle' && i + 1 < rest.length) opts.bundlePath = rest[++i];
    else if (arg === '--expected-sha256' && i + 1 < rest.length) opts.expectedSha256 = rest[++i];
    else if (arg === '--expected-version' && i + 1 < rest.length) opts.expectedVersion = rest[++i];
    else if (arg === '--expected-commit' && i + 1 < rest.length) opts.expectedCommit = rest[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return { command, opts };
}

async function main() {
  const { command, opts } = parseArgs(process.argv.slice(2));
  if (command === 'package') {
    const result = packageControlledNodeImageBundle(opts);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (command === 'restore') {
    const result = restoreControlledNodeImageBundle(opts);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (command === 'verify-restored') {
    const result = await verifyRestoredControlledNodeBundle(opts);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  throw new Error(`Unknown command: ${command || '(none)'}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

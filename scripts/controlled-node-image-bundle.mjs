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
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SHA256_RE = /^[0-9a-f]{64}$/i;
const DATA_EXTENSIONS = new Set(['.json', '.zip', '.dmg', '.dll', '.cat', '.deb', '.pkg', '.iss', '.ps1', '.cmd', '.txt']);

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
    [
      '--sort=name',
      '--owner=0',
      '--group=0',
      '--numeric-owner',
      '--exclude=installers',
      '--exclude=installers/*',
      '--exclude=daemon-runtime/*.tar.gz',
      '--exclude=daemon-runtime/*.zip',
      '-czf',
      absOut,
      '-C',
      absDir,
      '.',
    ],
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

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--artifacts-dir' && i + 1 < rest.length) opts.artifactsDir = rest[++i];
    else if (arg === '--out' && i + 1 < rest.length) opts.outFile = rest[++i];
    else if (arg === '--bundle' && i + 1 < rest.length) opts.bundlePath = rest[++i];
    else if (arg === '--expected-sha256' && i + 1 < rest.length) opts.expectedSha256 = rest[++i];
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
  throw new Error(`Unknown command: ${command || '(none)'}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

#!/usr/bin/env node
/**
 * Prepare and idempotently archive the pinned Windows V_transition release
 * (`shared/windows-transition-release.json`) without polluting the mutable
 * `controlled-node-image-bundle.tar.gz` cache.
 *
 * Commands:
 *   node scripts/windows-transition-archive.mjs prepare-dir [--artifacts-dir server/controlled-node-artifacts] [--out-dir ...] [--bundle ...] [--candidate-bundle ...]
 *   node scripts/windows-transition-archive.mjs archive-remote [--bundle ...] [--candidate-bundle ...] [--r2-prefix ...]
 *   node scripts/windows-transition-archive.mjs verify [--artifacts-dir server/controlled-node-artifacts] [--transition-dir ...]
 */

import { execFile as execFileCb, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import windowsTransitionRelease from '../shared/windows-transition-release.json' with { type: 'json' };
import { restoreExecutableBits, sha256FileSync, verifyTarArchiveSafe } from './controlled-node-image-bundle.mjs';

const execFile = promisify(execFileCb);

export const WINDOWS_TRANSITION_R2_CACHE_CONTROL = 'public, max-age=31536000, immutable';
export const WINDOWS_TRANSITION_ARCHIVE_SUBDIR = 'windows-transition';
const SHA256_RE = /^[0-9a-f]{64}$/i;
const MAX_ATTEMPTS = 3;
const DATA_EXTENSIONS = new Set(['.json', '.zip', '.dmg', '.dll', '.cat', '.deb', '.pkg', '.iss', '.ps1', '.cmd', '.txt']);
const FOREIGN_DIRECTORY_MARKERS = new Set([
  '.git',
  'node_modules',
  'package.json',
  'server',
  'src',
  'web',
  'daemon-runtime',
  'installers',
  'release-provenance.json',
  'imcodes-node-linux',
  'imcodes-node-macos',
  'imcodes-node-linux-glibc217',
]);

function normalizeTrimmed(raw) {
  return typeof raw === 'string' ? raw.trim() : '';
}

function normalizePrefix(raw) {
  return normalizeTrimmed(raw).replace(/^\/+|\/+$/gu, '');
}

function isDataFile(fileName) {
  if (fileName.endsWith('.tar.gz')) return true;
  const dot = fileName.lastIndexOf('.');
  return dot >= 0 ? DATA_EXTENSIONS.has(fileName.slice(dot).toLowerCase()) : false;
}

function isSafeRelativePath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.startsWith('/') || relPath.includes('\\') || relPath.includes('\0')) {
    return false;
  }
  return relPath.split('/').every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

export function validateTransitionReleaseMetadata(release = windowsTransitionRelease) {
  if (!release || typeof release !== 'object' || Array.isArray(release)) {
    throw new Error('invalid_windows_transition_release_metadata');
  }
  if (release.schemaVersion !== 1 || !normalizeTrimmed(release.version)) {
    throw new Error('invalid_windows_transition_release_version');
  }
  if (!normalizeTrimmed(release.r2Prefix) || !normalizeTrimmed(release.githubTag) || !normalizeTrimmed(release.githubRepo)) {
    throw new Error('invalid_windows_transition_release_location');
  }
  if (!normalizeTrimmed(release.bundleAssetName) || !SHA256_RE.test(normalizeTrimmed(release.bundleSha256))
    || !Number.isSafeInteger(release.bundleSizeBytes) || release.bundleSizeBytes <= 0) {
    throw new Error('invalid_windows_transition_bundle_spec');
  }
  if (!SHA256_RE.test(normalizeTrimmed(release.fullImageBundleSha256))
    || !Number.isSafeInteger(release.fullImageBundleSizeBytes) || release.fullImageBundleSizeBytes <= 0) {
    throw new Error('invalid_windows_transition_full_bundle_spec');
  }
  if (!SHA256_RE.test(normalizeTrimmed(release.authenticodeSignerSha256))) {
    throw new Error('invalid_windows_transition_signer');
  }
  if (!release.files || typeof release.files !== 'object' || Array.isArray(release.files)) {
    throw new Error('invalid_windows_transition_files');
  }
  for (const [relPath, spec] of Object.entries(release.files)) {
    if (!isSafeRelativePath(relPath)) {
      throw new Error(`unsafe_transition_file_path:${relPath}`);
    }
    if (!spec || typeof spec !== 'object' || !SHA256_RE.test(normalizeTrimmed(spec.sha256))
      || !Number.isSafeInteger(spec.sizeBytes) || spec.sizeBytes <= 0) {
      throw new Error(`invalid_transition_file_spec:${relPath}`);
    }
    if (spec.assetFilename !== undefined && !isSafeRelativePath(spec.assetFilename)) {
      throw new Error(`invalid_transition_asset_filename:${relPath}`);
    }
  }
  return release;
}

function assertNoSymlinks(rootDir) {
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`unsafe_transition_symlink:${full}`);
      }
      if (entry.isDirectory()) {
        visit(full);
      }
    }
  };
  visit(rootDir);
}

/**
 * Guard every write/replace target for `windows-transition` BEFORE any deletion:
 * rejects empty paths, filesystem roots, cwd and its ancestors, tmpdir root,
 * symlinks, the main artifacts root, and any non-empty directory holding files
 * outside `release.files`.
 */
export function assertSafeTransitionTargetDir(
  transitionDir,
  {
    artifactsDir,
    release = windowsTransitionRelease,
  } = {},
) {
  validateTransitionReleaseMetadata(release);
  if (typeof transitionDir !== 'string' || !transitionDir.trim()) {
    throw new Error('invalid_transition_dir:empty');
  }
  const absDir = resolve(transitionDir.trim());
  const absCwd = resolve(process.cwd());
  const absTmp = resolve(tmpdir());
  const fsRoot = parse(absDir).root;

  if (absDir === fsRoot || absDir === absTmp) {
    throw new Error(`unsafe_transition_dir_root:${absDir}`);
  }
  if (absDir === absCwd || absCwd.startsWith(`${absDir}${sep}`)) {
    throw new Error(`unsafe_transition_dir_cwd_or_ancestor:${absDir}`);
  }
  if (typeof artifactsDir === 'string' && artifactsDir.trim()) {
    const absArtifacts = resolve(artifactsDir.trim());
    if (absDir === absArtifacts) {
      throw new Error(`unsafe_transition_dir_equals_artifacts_dir:${absDir}`);
    }
  }

  if (!existsSync(absDir)) {
    return absDir;
  }

  const st = lstatSync(absDir);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error(`unsafe_transition_dir_not_directory:${absDir}`);
  }

  const topEntries = readdirSync(absDir);
  if (topEntries.length === 0) {
    return absDir;
  }

  for (const name of topEntries) {
    if (FOREIGN_DIRECTORY_MARKERS.has(name)) {
      throw new Error(`unsafe_transition_dir_foreign_content:${absDir}:${name}`);
    }
  }

  const expectedFiles = new Set(Object.keys(release.files));
  const expectedDirs = new Set();
  for (const rel of expectedFiles) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      expectedDirs.add(parts.slice(0, i).join('/'));
    }
  }

  let sawAnyTransitionEntry = false;
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`unsafe_transition_symlink:${full}`);
      }
      const rel = relative(absDir, full).replaceAll('\\', '/');
      if (entry.isDirectory()) {
        if (!expectedDirs.has(rel)) {
          throw new Error(`unsafe_transition_dir_unexpected_entry:${rel}`);
        }
        visit(full);
      } else if (entry.isFile()) {
        if (!expectedFiles.has(rel)) {
          throw new Error(`unsafe_transition_dir_unexpected_entry:${rel}`);
        }
        sawAnyTransitionEntry = true;
      } else {
        throw new Error(`unsafe_transition_dir_unexpected_entry:${rel}`);
      }
    }
  };
  visit(absDir);

  if (!sawAnyTransitionEntry) {
    throw new Error(`unsafe_transition_dir_unrecognized:${absDir}`);
  }
  return absDir;
}

export function verifyWindowsTransitionDir({
  transitionDir,
  release = windowsTransitionRelease,
}) {
  validateTransitionReleaseMetadata(release);
  if (typeof transitionDir !== 'string' || !transitionDir.trim()) {
    throw new Error('invalid_transition_dir:empty');
  }
  const absDir = resolve(transitionDir.trim());
  if (!existsSync(absDir)) {
    throw new Error(`missing_transition_dir:${absDir}`);
  }
  const rootStat = lstatSync(absDir);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error(`unsafe_transition_dir:${absDir}`);
  }
  assertNoSymlinks(absDir);

  let verifiedCount = 0;
  for (const [relPath, spec] of Object.entries(release.files)) {
    const filePath = join(absDir, ...relPath.split('/'));
    if (!existsSync(filePath)) {
      throw new Error(`missing_transition_file:${relPath}`);
    }
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new Error(`unsafe_transition_file:${relPath}`);
    }
    if (st.size !== spec.sizeBytes) {
      throw new Error(`transition_file_size_mismatch:${relPath}:expected=${spec.sizeBytes}:actual=${st.size}`);
    }
    const actualSha = sha256FileSync(filePath);
    if (actualSha !== spec.sha256.toLowerCase()) {
      throw new Error(`transition_file_sha256_mismatch:${relPath}:expected=${spec.sha256}:actual=${actualSha}`);
    }
    verifiedCount += 1;
  }

  const releaseManifest = JSON.parse(readFileSync(join(absDir, 'release-artifacts-manifest.json'), 'utf8'));
  if (!releaseManifest || releaseManifest.schemaVersion !== 1 || releaseManifest.version !== release.version
    || !releaseManifest.artifacts || typeof releaseManifest.artifacts !== 'object') {
    throw new Error(`transition_manifest_version_mismatch:${releaseManifest?.version}`);
  }
  const expectedSigner = release.authenticodeSignerSha256.toLowerCase();
  const nodeEntry = releaseManifest.artifacts['node:win:x64'];
  if (!nodeEntry || nodeEntry.version !== release.version || nodeEntry.sha256 !== release.files['imcodes-node.exe'].sha256
    || String(nodeEntry.authenticodeSignerSha256 ?? '').toLowerCase() !== expectedSigner) {
    throw new Error('transition_release_manifest_node_mismatch');
  }
  const desktopWinManifest = JSON.parse(readFileSync(join(absDir, 'desktop-release-win32-x64.manifest.json'), 'utf8'));
  if (!desktopWinManifest || desktopWinManifest.releaseVersion !== release.version
    || desktopWinManifest.targets?.['win32-x64']?.components?.['imcodes-node']?.sha256 !== release.files['imcodes-node.exe'].sha256) {
    throw new Error('transition_desktop_manifest_mismatch');
  }
  const workerManifest = JSON.parse(
    readFileSync(join(absDir, 'remote-desktop-worker', 'win32-x64', 'imcodes-remote-desktop-worker.exe.manifest.json'), 'utf8'),
  );
  if (!workerManifest || workerManifest.workerVersion !== release.version
    || String(workerManifest.authenticodeSignerSha256 ?? '').toLowerCase() !== expectedSigner) {
    throw new Error('transition_worker_manifest_mismatch');
  }

  return {
    transitionDir: absDir,
    version: release.version,
    fileCount: verifiedCount,
  };
}

function makePosixUstarHeader(name, mode, size, typeflag) {
  const hdr = Buffer.alloc(512, 0);
  if (Buffer.byteLength(name) > 100) {
    throw new Error(`tar_path_too_long:${name}`);
  }
  hdr.write(name, 0, 100, 'ascii');
  hdr.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  hdr.write('0000000\0', 108, 8, 'ascii');
  hdr.write('0000000\0', 116, 8, 'ascii');
  hdr.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  hdr.write('00000000000\0', 136, 12, 'ascii');
  hdr.fill(0x20, 148, 156);
  hdr.write(typeflag, 156, 1, 'ascii');
  hdr.write('ustar\0', 257, 6, 'ascii');
  hdr.write('00', 263, 2, 'ascii');
  hdr.write('root', 265, 32, 'ascii');
  hdr.write('root', 297, 32, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += hdr[i];
  hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return hdr;
}

/**
 * Build a reproducible cross-platform `.tar.gz` archive containing only the
 * verified `release.files` entries so every CI runner produces the pinned digest.
 */
export function buildDeterministicWindowsTransitionBundle({
  sourceDir,
  outPath,
  release = windowsTransitionRelease,
}) {
  validateTransitionReleaseMetadata(release);
  verifyWindowsTransitionDir({ transitionDir: sourceDir, release });
  const absSourceDir = resolve(sourceDir);
  const absOutPath = resolve(outPath);
  const sortedFiles = Object.keys(release.files).sort();

  const dirs = new Set();
  for (const rel of sortedFiles) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      dirs.add(`${parts.slice(0, i).join('/')}/`);
    }
  }

  const chunks = [];
  for (const dirEntry of [...dirs].sort()) {
    chunks.push(makePosixUstarHeader(dirEntry, 0o755, 0, '5'));
  }
  for (const rel of sortedFiles) {
    const data = readFileSync(join(absSourceDir, ...rel.split('/')));
    chunks.push(makePosixUstarHeader(rel, isDataFile(rel) ? 0o644 : 0o755, data.length, '0'));
    chunks.push(data);
    const rem = data.length % 512;
    if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));

  const gz = gzipSync(Buffer.concat(chunks), { level: 9 });
  gz[9] = 3; // Canonical Unix OS byte so Linux/macOS/Windows match byte-for-byte.
  mkdirSync(dirname(absOutPath), { recursive: true });
  writeFileSync(absOutPath, gz);

  verifyTarArchiveSafe(absOutPath);
  const sha256 = sha256FileSync(absOutPath);
  const sizeBytes = gz.length;
  if (sizeBytes !== release.bundleSizeBytes || sha256 !== release.bundleSha256.toLowerCase()) {
    throw new Error(
      `transition_bundle_digest_mismatch:expected=${release.bundleSha256}:${release.bundleSizeBytes}:actual=${sha256}:${sizeBytes}`,
    );
  }
  return { bundlePath: absOutPath, sha256, sizeBytes };
}

function listTarMemberNames(bundlePath) {
  const listing = execFileSync('tar', ['-tzf', resolve(bundlePath)], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return listing
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

function classifyLocalBundle(filePath, release) {
  if (!filePath || !existsSync(filePath)) return null;
  const st = lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink()) return null;
  const sha = sha256FileSync(filePath);
  if (st.size === release.bundleSizeBytes && sha === release.bundleSha256.toLowerCase()) {
    return { kind: 'transition', sha256: sha, sizeBytes: st.size };
  }
  if (st.size === release.fullImageBundleSizeBytes && sha === release.fullImageBundleSha256.toLowerCase()) {
    return { kind: 'full', sha256: sha, sizeBytes: st.size };
  }
  return null;
}

export function extractWindowsTransitionFilesFromBundle({
  bundlePath,
  transitionDir,
  artifactsDir,
  release = windowsTransitionRelease,
}) {
  validateTransitionReleaseMetadata(release);
  const absTransitionDir = assertSafeTransitionTargetDir(transitionDir, { artifactsDir, release });
  if (typeof bundlePath !== 'string' || !bundlePath.trim()) {
    throw new Error('missing_bundle_file:empty');
  }
  const absBundle = resolve(bundlePath.trim());
  if (!existsSync(absBundle)) {
    throw new Error(`missing_bundle_file:${absBundle}`);
  }
  const bundleStat = lstatSync(absBundle);
  if (!bundleStat.isFile() || bundleStat.isSymbolicLink()) {
    throw new Error(`unsafe_bundle_file:${absBundle}`);
  }
  const matched = classifyLocalBundle(absBundle, release);
  if (!matched) {
    const actualSha = sha256FileSync(absBundle);
    throw new Error(`bundle_digest_mismatch:${absBundle}:size=${bundleStat.size}:sha256=${actualSha}`);
  }

  verifyTarArchiveSafe(absBundle);

  const memberByNormalizedPath = new Map();
  for (const rawMember of listTarMemberNames(absBundle)) {
    const clean = rawMember.replace(/^\.\//u, '').replace(/\/+$/u, '');
    if (clean && !memberByNormalizedPath.has(clean)) {
      memberByNormalizedPath.set(clean, rawMember);
    }
  }

  const selectedMembers = [];
  for (const relPath of Object.keys(release.files)) {
    const member = memberByNormalizedPath.get(relPath);
    if (!member) {
      throw new Error(`missing_bundle_member:${relPath}`);
    }
    selectedMembers.push(member);
  }

  const parentDir = dirname(absTransitionDir);
  mkdirSync(parentDir, { recursive: true });
  const stagingDir = mkdtempSync(join(parentDir, '.windows-transition-staging-'));
  try {
    execFileSync(
      'tar',
      ['--no-same-owner', '--no-same-permissions', '-xzf', absBundle, '-C', stagingDir, ...selectedMembers],
      { stdio: 'pipe' },
    );
    restoreExecutableBits(stagingDir);
    const verified = verifyWindowsTransitionDir({ transitionDir: stagingDir, release });
    assertSafeTransitionTargetDir(absTransitionDir, { artifactsDir, release });
    rmSync(absTransitionDir, { recursive: true, force: true });
    renameSync(stagingDir, absTransitionDir);
    return {
      prepared: true,
      bundleKind: matched.kind,
      transitionDir: absTransitionDir,
      version: verified.version,
      fileCount: verified.fileCount,
    };
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
}

function defaultSleep(ms) {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

async function defaultRunAws(args, env) {
  const { stdout, stderr } = await execFile('aws', args, {
    env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout: stdout ?? '', stderr: stderr ?? '' };
}

async function defaultRunGh(args, env) {
  const { stdout, stderr } = await execFile('gh', args, {
    env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout: stdout ?? '', stderr: stderr ?? '' };
}

async function downloadHttpsToFile(url, outFile, fetchImpl = globalThis.fetch, headers = undefined) {
  const response = await fetchImpl(url, {
    ...(headers ? { headers } : {}),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok || !response.body) {
    const err = new Error(`http_${response.status}:${url}`);
    err.httpStatus = response.status;
    throw err;
  }
  mkdirSync(dirname(outFile), { recursive: true });
  const hash = createHash('sha256');
  let sizeBytes = 0;
  const writable = createWriteStream(outFile);
  const readable = Readable.fromWeb(response.body);
  readable.on('data', (chunk) => {
    sizeBytes += chunk.length;
    hash.update(chunk);
  });
  await pipeline(readable, writable);
  return { sha256: hash.digest('hex'), sizeBytes };
}

function isAwsNotFoundError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.httpStatus === 404 || err.statusCode === 404) return true;
  const haystack = `${err.message ?? ''}\n${err.stderr ?? ''}\n${err.stdout ?? ''}\n${err.code ?? ''}`;
  return /\b(?:NotFound|NoSuchKey|404)\b|\(404\)|Not Found/iu.test(haystack);
}

function buildAwsCredsFromOptions(options = {}, env = process.env) {
  const accountId = normalizeTrimmed(options.accountId ?? env.R2_ACCOUNT_ID);
  const bucket = normalizeTrimmed(options.bucket ?? env.R2_BUCKET);
  const accessKeyId = normalizeTrimmed(options.accessKeyId ?? env.R2_ACCESS_KEY_ID);
  const secretAccessKey = normalizeTrimmed(options.secretAccessKey ?? env.R2_SECRET_ACCESS_KEY);
  const rootPrefix = normalizePrefix(options.bucketRootPrefix ?? options.r2RootPrefix ?? env.R2_PREFIX ?? env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX);
  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) {
    return null;
  }
  return {
    accountId,
    bucket,
    accessKeyId,
    secretAccessKey,
    rootPrefix,
    endpointUrl: `https://${accountId}.r2.cloudflarestorage.com`,
    awsEnv: {
      ...env,
      AWS_ACCESS_KEY_ID: accessKeyId,
      AWS_SECRET_ACCESS_KEY: secretAccessKey,
      AWS_DEFAULT_REGION: 'auto',
      AWS_REQUEST_CHECKSUM_CALCULATION: env.AWS_REQUEST_CHECKSUM_CALCULATION || 'when_required',
      AWS_RESPONSE_CHECKSUM_VALIDATION: env.AWS_RESPONSE_CHECKSUM_VALIDATION || 'when_required',
    },
  };
}

async function acquireVerifiedBundleToPath({
  outPath,
  release,
  explicitBundle,
  candidateBundle,
  r2BaseUrl,
  r2RootPrefix,
  githubBaseUrl,
  awsCreds,
  fetchImpl = globalThis.fetch,
  runAws = defaultRunAws,
  sleep = defaultSleep,
  retryDelayMs = 5_000,
}) {
  if (explicitBundle) {
    const abs = resolve(explicitBundle);
    const matched = classifyLocalBundle(abs, release);
    if (!matched) {
      throw new Error(`explicit_bundle_invalid:${abs}`);
    }
    return { bundlePath: abs, kind: matched.kind, source: 'explicit-bundle' };
  }
  if (candidateBundle) {
    const absCand = resolve(candidateBundle);
    const matched = classifyLocalBundle(absCand, release);
    if (matched) {
      return { bundlePath: absCand, kind: matched.kind, source: 'candidate-bundle' };
    }
  }

  const baseUrl = normalizeTrimmed(r2BaseUrl || release.r2BaseUrl || 'https://dl.im.codes').replace(/\/+$/u, '');
  const ghBase = normalizeTrimmed(githubBaseUrl || 'https://github.com').replace(/\/+$/u, '');
  const cleanRoot = normalizePrefix(r2RootPrefix ?? awsCreds?.rootPrefix ?? '');
  const rootPart = cleanRoot ? `${cleanRoot}/` : '';
  const permanentPrefix = normalizePrefix(release.r2Prefix);
  const channel = normalizeTrimmed(release.r2Channel || 'dev');
  const transitionBundleName = normalizeTrimmed(release.bundleAssetName);
  const fullBundleName = normalizeTrimmed(release.fullImageBundleFilename || 'controlled-node-image-bundle.tar.gz');

  const httpCandidates = [
    {
      url: `${baseUrl}/${rootPart}${permanentPrefix}/${transitionBundleName}`,
      expectedSha256: release.bundleSha256.toLowerCase(),
      expectedSizeBytes: release.bundleSizeBytes,
      kind: 'transition',
    },
    {
      url: `${ghBase}/${release.githubRepo}/releases/download/${encodeURIComponent(release.githubTag)}/${encodeURIComponent(transitionBundleName)}`,
      expectedSha256: release.bundleSha256.toLowerCase(),
      expectedSizeBytes: release.bundleSizeBytes,
      kind: 'transition',
    },
    {
      url: `${baseUrl}/${rootPart}${channel}/meta/${fullBundleName}`,
      expectedSha256: release.fullImageBundleSha256.toLowerCase(),
      expectedSizeBytes: release.fullImageBundleSizeBytes,
      kind: 'full',
    },
  ];
  const errors = [];

  for (const candidate of httpCandidates) {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        const result = await downloadHttpsToFile(candidate.url, outPath, fetchImpl);
        if (result.sizeBytes !== candidate.expectedSizeBytes || result.sha256 !== candidate.expectedSha256) {
          rmSync(outPath, { force: true });
          errors.push(`digest_mismatch:${candidate.url}:${result.sha256}`);
          break;
        }
        return { bundlePath: outPath, kind: candidate.kind, source: candidate.url };
      } catch (err) {
        rmSync(outPath, { force: true });
        errors.push(`${candidate.url}:${err instanceof Error ? err.message : String(err)}`);
        if (attempt < MAX_ATTEMPTS && retryDelayMs > 0) {
          await sleep(attempt * retryDelayMs);
        }
      }
    }
  }

  if (awsCreds) {
    const s3Candidates = [
      {
        key: `${rootPart}${permanentPrefix}/${transitionBundleName}`,
        expectedSha256: release.bundleSha256.toLowerCase(),
        expectedSizeBytes: release.bundleSizeBytes,
        kind: 'transition',
      },
      {
        key: `${rootPart}${channel}/meta/${fullBundleName}`,
        expectedSha256: release.fullImageBundleSha256.toLowerCase(),
        expectedSizeBytes: release.fullImageBundleSizeBytes,
        kind: 'full',
      },
    ];
    for (const candidate of s3Candidates) {
      const s3Uri = `s3://${awsCreds.bucket}/${candidate.key}`;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        try {
          await runAws(['s3', 'cp', s3Uri, outPath, '--endpoint-url', awsCreds.endpointUrl, '--no-progress'], awsCreds.awsEnv);
          const actualSha = sha256FileSync(outPath);
          const actualSize = lstatSync(outPath).size;
          if (actualSize !== candidate.expectedSizeBytes || actualSha !== candidate.expectedSha256) {
            rmSync(outPath, { force: true });
            errors.push(`digest_mismatch:${s3Uri}:${actualSha}`);
            break;
          }
          return { bundlePath: outPath, kind: candidate.kind, source: s3Uri };
        } catch (err) {
          rmSync(outPath, { force: true });
          errors.push(`${s3Uri}:${err instanceof Error ? err.message : String(err)}`);
          if (attempt < MAX_ATTEMPTS && retryDelayMs > 0) {
            await sleep(attempt * retryDelayMs);
          }
        }
      }
    }
  }

  throw new Error(`windows_transition_bundle_unavailable:${errors.join(' | ')}`);
}

export async function prepareWindowsTransitionDir(options = {}) {
  const release = validateTransitionReleaseMetadata(options.release ?? windowsTransitionRelease);
  const env = options.env ?? process.env;

  if (options.artifactsDir !== undefined && (typeof options.artifactsDir !== 'string' || !options.artifactsDir.trim())) {
    throw new Error('invalid_artifacts_dir:empty');
  }
  if (options.transitionDir !== undefined && (typeof options.transitionDir !== 'string' || !options.transitionDir.trim())) {
    throw new Error('invalid_transition_dir:empty');
  }

  const artifactsDir = resolve((options.artifactsDir ?? 'server/controlled-node-artifacts').trim());
  const transitionDir = assertSafeTransitionTargetDir(
    options.transitionDir !== undefined
      ? options.transitionDir
      : join(artifactsDir, WINDOWS_TRANSITION_ARCHIVE_SUBDIR),
    { artifactsDir, release },
  );

  try {
    const verified = verifyWindowsTransitionDir({ transitionDir, release });
    return { skipped: true, prepared: false, ...verified };
  } catch {
    // Missing or damaged recognized windows-transition directory; rebuild cleanly below.
  }

  mkdirSync(dirname(transitionDir), { recursive: true });
  const tmpDir = mkdtempSync(join(dirname(transitionDir), '.windows-transition-dl-'));
  const bundleDownloadPath = join(tmpDir, 'downloaded-bundle.tar.gz');
  try {
    const awsCreds = buildAwsCredsFromOptions(options, env);
    const acquired = await acquireVerifiedBundleToPath({
      outPath: bundleDownloadPath,
      release,
      explicitBundle: options.bundlePath,
      candidateBundle: options.candidateBundlePath,
      r2BaseUrl: options.r2BaseUrl ?? env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL,
      r2RootPrefix: options.r2RootPrefix ?? env.R2_PREFIX ?? env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX,
      githubBaseUrl: options.githubBaseUrl ?? env.CONTROLLED_NODE_ARTIFACT_GITHUB_BASE_URL,
      awsCreds,
      fetchImpl: options.fetchImpl,
      runAws: options.runAws,
      sleep: options.sleep,
      retryDelayMs: options.retryDelayMs,
    });
    const extracted = extractWindowsTransitionFilesFromBundle({
      bundlePath: acquired.bundlePath,
      transitionDir,
      artifactsDir,
      release,
    });
    return {
      skipped: false,
      source: acquired.source,
      ...extracted,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function queryR2ObjectStatus({
  runAws,
  awsCreds,
  remoteKey,
  expectedSize,
  expectedSha256,
  tmpVerifyDir,
  sleep,
  retryDelayMs,
}) {
  const normalizedExpected = expectedSha256.toLowerCase();
  let headJson;
  let lastHeadErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const { stdout } = await runAws([
        's3api',
        'head-object',
        '--bucket',
        awsCreds.bucket,
        '--key',
        remoteKey,
        '--checksum-mode',
        'ENABLED',
        '--endpoint-url',
        awsCreds.endpointUrl,
        '--output',
        'json',
      ], awsCreds.awsEnv);
      headJson = JSON.parse(stdout || '{}');
      lastHeadErr = undefined;
      break;
    } catch (err) {
      if (isAwsNotFoundError(err)) {
        return { status: 'missing' };
      }
      lastHeadErr = err;
      if (attempt < MAX_ATTEMPTS && retryDelayMs > 0) {
        await sleep(attempt * retryDelayMs);
      }
    }
  }
  if (lastHeadErr || !headJson) {
    throw lastHeadErr ?? new Error(`r2_head_object_failed:${remoteKey}`);
  }

  const contentLength = Number(headJson.ContentLength);
  if (!Number.isSafeInteger(contentLength) || contentLength !== expectedSize) {
    return { status: 'mismatch', reason: 'size_mismatch', actualSize: contentLength };
  }

  const rawStorageSha = headJson.ChecksumSHA256;
  const checksumType = typeof headJson.ChecksumType === 'string'
    ? headJson.ChecksumType.trim().toUpperCase()
    : '';
  // Only trust HeadObject ChecksumSHA256 as a full-object digest when S3/R2 explicitly
  // reports ChecksumType=FULL_OBJECT and a canonical 44-char base64 SHA-256 (32 bytes).
  // COMPOSITE multipart checksums (with or without `-N` suffix), missing ChecksumType, or
  // non-canonical values fall through to body read-back SHA-256 verification.
  if (checksumType === 'FULL_OBJECT' && typeof rawStorageSha === 'string') {
    const trimmedSha = rawStorageSha.trim();
    if (/^[A-Za-z0-9+/]{43}=$/u.test(trimmedSha)) {
      const decoded = Buffer.from(trimmedSha, 'base64');
      if (decoded.length === 32 && decoded.toString('base64') === trimmedSha) {
        const storageShaHex = decoded.toString('hex').toLowerCase();
        if (SHA256_RE.test(storageShaHex)) {
          return storageShaHex === normalizedExpected
            ? { status: 'verified' }
            : { status: 'mismatch', reason: 'checksum_sha256_mismatch', actualSha256: storageShaHex };
        }
      }
    }
  }

  // Without storage-verified ChecksumSHA256, never rely on self-written Metadata.sha256:
  // read back the stored body and verify its actual SHA-256 digest.
  const verifyPath = join(tmpVerifyDir, `r2-verify-${createHash('sha256').update(remoteKey).digest('hex')}`);
  let lastGetErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      await runAws([
        's3',
        'cp',
        `s3://${awsCreds.bucket}/${remoteKey}`,
        verifyPath,
        '--endpoint-url',
        awsCreds.endpointUrl,
        '--no-progress',
      ], awsCreds.awsEnv);
      const actualSize = lstatSync(verifyPath).size;
      const actualSha = sha256FileSync(verifyPath);
      if (actualSize !== expectedSize || actualSha !== normalizedExpected) {
        return { status: 'mismatch', reason: 'body_sha256_mismatch', actualSize, actualSha256: actualSha };
      }
      return { status: 'verified' };
    } catch (err) {
      if (isAwsNotFoundError(err)) {
        return { status: 'missing' };
      }
      lastGetErr = err;
      if (attempt < MAX_ATTEMPTS && retryDelayMs > 0) {
        await sleep(attempt * retryDelayMs);
      }
    } finally {
      rmSync(verifyPath, { force: true });
    }
  }
  throw lastGetErr ?? new Error(`r2_body_verify_failed:${remoteKey}`);
}

async function uploadAndVerifyR2Object({
  runAws,
  awsCreds,
  localFile,
  remoteKey,
  expectedSize,
  expectedSha256,
  tmpVerifyDir,
  sleep,
  retryDelayMs,
}) {
  const normalizedExpected = expectedSha256.toLowerCase();
  if (lstatSync(localFile).size !== expectedSize || sha256FileSync(localFile) !== normalizedExpected) {
    throw new Error(`local_upload_digest_mismatch:${remoteKey}`);
  }
  const s3Uri = `s3://${awsCreds.bucket}/${remoteKey}`;
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      const existing = await queryR2ObjectStatus({
        runAws,
        awsCreds,
        remoteKey,
        expectedSize,
        expectedSha256: normalizedExpected,
        tmpVerifyDir,
        sleep,
        retryDelayMs,
      });
      if (existing.status === 'verified') {
        return;
      }
    }
    try {
      await runAws([
        's3',
        'cp',
        localFile,
        s3Uri,
        '--cache-control',
        WINDOWS_TRANSITION_R2_CACHE_CONTROL,
        '--metadata',
        `sha256=${normalizedExpected}`,
        '--endpoint-url',
        awsCreds.endpointUrl,
        '--no-progress',
      ], awsCreds.awsEnv);
      const verified = await queryR2ObjectStatus({
        runAws,
        awsCreds,
        remoteKey,
        expectedSize,
        expectedSha256: normalizedExpected,
        tmpVerifyDir,
        sleep,
        retryDelayMs,
      });
      if (verified.status === 'verified') {
        return;
      }
      lastErr = new Error(`r2_post_upload_verify_${verified.status}:${remoteKey}`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt < MAX_ATTEMPTS && retryDelayMs > 0) {
      await sleep(attempt * retryDelayMs);
    }
  }
  throw lastErr ?? new Error(`r2_upload_failed:${remoteKey}`);
}

async function queryGitHubAssetStatus({
  release,
  ghToken,
  runGh,
  ghEnv,
  fetchImpl,
  tmpVerifyDir,
  sleep,
  retryDelayMs,
}) {
  let rel;
  let lastApiErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const { stdout } = await runGh([
        'api',
        `repos/${release.githubRepo}/releases/tags/${release.githubTag}`,
      ], ghEnv);
      rel = JSON.parse(stdout || '{}');
      lastApiErr = undefined;
      break;
    } catch (err) {
      lastApiErr = err;
      if (attempt < MAX_ATTEMPTS && retryDelayMs > 0) {
        await sleep(attempt * retryDelayMs);
      }
    }
  }
  if (lastApiErr || !rel || typeof rel !== 'object') {
    throw lastApiErr ?? new Error(`github_release_query_failed:${release.githubTag}`);
  }

  const asset = Array.isArray(rel.assets)
    ? rel.assets.find((a) => a && a.name === release.bundleAssetName)
    : undefined;
  if (!asset) {
    return { status: 'missing' };
  }
  const expectedSha = release.bundleSha256.toLowerCase();
  if (asset.size !== release.bundleSizeBytes) {
    return { status: 'mismatch', reason: 'size_mismatch', actualSize: asset.size };
  }
  if (typeof asset.digest === 'string' && asset.digest.trim()) {
    const normalizedDigest = asset.digest.trim().toLowerCase();
    if (/^sha256:[0-9a-f]{64}$/u.test(normalizedDigest)) {
      return normalizedDigest === `sha256:${expectedSha}`
        ? { status: 'verified' }
        : { status: 'mismatch', reason: 'digest_mismatch', actualDigest: normalizedDigest };
    }
  }
  if (!asset.browser_download_url) {
    throw new Error(`github_asset_missing_download_url:${release.bundleAssetName}`);
  }
  const dlTmp = join(tmpVerifyDir, 'gh-asset-verify.tar.gz');
  let lastDlErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const dl = await downloadHttpsToFile(
        asset.browser_download_url,
        dlTmp,
        fetchImpl,
        ghToken ? { authorization: `Bearer ${ghToken}` } : undefined,
      );
      if (dl.sizeBytes !== release.bundleSizeBytes || dl.sha256 !== expectedSha) {
        return { status: 'mismatch', reason: 'body_sha256_mismatch', actualSize: dl.sizeBytes, actualSha256: dl.sha256 };
      }
      return { status: 'verified' };
    } catch (err) {
      if (err && typeof err === 'object' && err.httpStatus === 404) {
        return { status: 'missing' };
      }
      lastDlErr = err;
      if (attempt < MAX_ATTEMPTS && retryDelayMs > 0) {
        await sleep(attempt * retryDelayMs);
      }
    } finally {
      rmSync(dlTmp, { force: true });
    }
  }
  throw lastDlErr ?? new Error(`github_asset_verify_download_failed:${release.bundleAssetName}`);
}

async function archiveGitHubReleaseAsset({
  release,
  initialStatus,
  deterministicBundlePath,
  ghToken,
  runGh,
  ghEnv,
  fetchImpl,
  tmpVerifyDir,
  sleep,
  retryDelayMs,
}) {
  let currentStatus = initialStatus;
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      currentStatus = await queryGitHubAssetStatus({
        release,
        ghToken,
        runGh,
        ghEnv,
        fetchImpl,
        tmpVerifyDir,
        sleep,
        retryDelayMs,
      });
    }
    if (currentStatus.status === 'verified') {
      return { archived: attempt > 1, skipped: attempt === 1, tag: release.githubTag, assetName: release.bundleAssetName };
    }
    const uploadArgs = [
      'release',
      'upload',
      release.githubTag,
      deterministicBundlePath,
      '--repo',
      release.githubRepo,
      ...(currentStatus.status === 'mismatch' ? ['--clobber'] : []),
    ];
    try {
      await runGh(uploadArgs, ghEnv);
      const postStatus = await queryGitHubAssetStatus({
        release,
        ghToken,
        runGh,
        ghEnv,
        fetchImpl,
        tmpVerifyDir,
        sleep,
        retryDelayMs,
      });
      if (postStatus.status === 'verified') {
        return { archived: true, tag: release.githubTag, assetName: release.bundleAssetName };
      }
      currentStatus = postStatus;
      lastErr = new Error(`github_release_post_upload_${postStatus.status}:${release.bundleAssetName}`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt < MAX_ATTEMPTS && retryDelayMs > 0) {
      await sleep(attempt * retryDelayMs);
    }
  }
  throw lastErr ?? new Error(`github_release_upload_failed:${release.githubTag}/${release.bundleAssetName}`);
}

export async function archiveWindowsTransitionRemote(options = {}) {
  const release = validateTransitionReleaseMetadata(options.release ?? windowsTransitionRelease);
  const env = options.env ?? process.env;
  const awsCreds = buildAwsCredsFromOptions(options, env);
  const ghToken = normalizeTrimmed(options.ghToken ?? env.GH_TOKEN ?? env.GITHUB_TOKEN);
  const hasGhCliHandler = typeof options.runGh === 'function' || Boolean(ghToken);

  if (!awsCreds && !hasGhCliHandler) {
    return {
      skipped: true,
      reason: 'missing_r2_and_github_credentials',
      r2: { skipped: true, reason: 'missing_r2_credentials' },
      github: { skipped: true, reason: 'missing_gh_token' },
    };
  }

  const runAws = options.runAws ?? defaultRunAws;
  const runGh = options.runGh ?? defaultRunGh;
  const sleep = options.sleep ?? defaultSleep;
  const retryDelayMs = options.retryDelayMs ?? 5_000;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const ghEnv = {
    ...env,
    ...(ghToken ? { GH_TOKEN: ghToken } : {}),
  };

  const r2Prefix = normalizePrefix(options.r2Prefix ?? release.r2Prefix);
  const r2Channel = normalizeTrimmed(options.r2Channel ?? release.r2Channel ?? 'dev');
  const bucketRoot = awsCreds?.rootPrefix ? `${awsCreds.rootPrefix}/` : '';
  const keyBase = `${bucketRoot}${r2Prefix}`;
  const bundleAssetName = normalizeTrimmed(release.bundleAssetName);

  const tmpRoot = mkdtempSync(join(resolve(options.tmpParentDir ?? process.cwd()), '.windows-transition-archive-'));
  const bundleDownloadPath = join(tmpRoot, 'downloaded-bundle.tar.gz');
  const extractedDir = join(tmpRoot, 'extracted');
  const deterministicBundlePath = join(tmpRoot, bundleAssetName);
  const tmpVerifyDir = join(tmpRoot, 'verify');
  mkdirSync(tmpVerifyDir, { recursive: true });

  try {
    const r2Objects = [
      {
        kind: 'bundle',
        remoteKey: `${keyBase}/${bundleAssetName}`,
        expectedSize: release.bundleSizeBytes,
        expectedSha256: release.bundleSha256.toLowerCase(),
        relPath: null,
      },
    ];
    for (const [relPath, spec] of Object.entries(release.files)) {
      if (relPath === 'release-artifacts-manifest.json' || !spec.assetFilename) continue;
      r2Objects.push({
        kind: 'asset',
        remoteKey: `${keyBase}/${r2Channel}/${spec.assetFilename}`,
        expectedSize: spec.sizeBytes,
        expectedSha256: spec.sha256.toLowerCase(),
        relPath,
      });
    }
    const manifestSpec = release.files['release-artifacts-manifest.json'];
    r2Objects.push({
      kind: 'manifest',
      remoteKey: `${keyBase}/${r2Channel}/release-artifacts-manifest.json`,
      expectedSize: manifestSpec.sizeBytes,
      expectedSha256: manifestSpec.sha256.toLowerCase(),
      relPath: 'release-artifacts-manifest.json',
    });

    const pendingR2Objects = [];
    if (awsCreds) {
      for (const obj of r2Objects) {
        const status = await queryR2ObjectStatus({
          runAws,
          awsCreds,
          remoteKey: obj.remoteKey,
          expectedSize: obj.expectedSize,
          expectedSha256: obj.expectedSha256,
          tmpVerifyDir,
          sleep,
          retryDelayMs,
        });
        if (status.status !== 'verified') {
          pendingR2Objects.push(obj);
        }
      }
    }

    let ghStatus = null;
    if (hasGhCliHandler) {
      ghStatus = await queryGitHubAssetStatus({
        release,
        ghToken,
        runGh,
        ghEnv,
        fetchImpl,
        tmpVerifyDir,
        sleep,
        retryDelayMs,
      });
    }
    const ghNeedsUpload = Boolean(ghStatus && ghStatus.status !== 'verified');

    if (pendingR2Objects.length === 0 && !ghNeedsUpload) {
      return {
        skipped: true,
        reason: 'already_archived',
        version: release.version,
        r2: awsCreds ? { skipped: true, reason: 'already_archived', r2Prefix: keyBase, checkedCount: r2Objects.length } : { skipped: true, reason: 'missing_r2_credentials' },
        github: hasGhCliHandler ? { skipped: true, reason: 'already_archived', tag: release.githubTag, assetName: bundleAssetName } : { skipped: true, reason: 'missing_gh_token' },
      };
    }

    const acquired = await acquireVerifiedBundleToPath({
      outPath: bundleDownloadPath,
      release,
      explicitBundle: options.bundlePath,
      candidateBundle: options.candidateBundlePath,
      r2BaseUrl: options.r2BaseUrl ?? env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL,
      r2RootPrefix: options.r2RootPrefix ?? env.R2_PREFIX ?? env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX,
      githubBaseUrl: options.githubBaseUrl ?? env.CONTROLLED_NODE_ARTIFACT_GITHUB_BASE_URL,
      awsCreds,
      fetchImpl,
      runAws,
      sleep,
      retryDelayMs,
    });

    extractWindowsTransitionFilesFromBundle({
      bundlePath: acquired.bundlePath,
      transitionDir: extractedDir,
      release,
    });

    const needsBundleArtifact = ghNeedsUpload || pendingR2Objects.some((o) => o.kind === 'bundle');
    if (needsBundleArtifact) {
      buildDeterministicWindowsTransitionBundle({
        sourceDir: extractedDir,
        outPath: deterministicBundlePath,
        release,
      });
    }

    let r2Result;
    if (!awsCreds) {
      r2Result = { skipped: true, reason: 'missing_r2_credentials' };
    } else if (pendingR2Objects.length === 0) {
      r2Result = { skipped: true, reason: 'already_archived', r2Prefix: keyBase, checkedCount: r2Objects.length };
    } else {
      const pendingKeys = new Set(pendingR2Objects.map((o) => o.remoteKey));
      const bundleTarget = r2Objects.find((o) => o.kind === 'bundle');
      if (bundleTarget && pendingKeys.has(bundleTarget.remoteKey)) {
        await uploadAndVerifyR2Object({
          runAws,
          awsCreds,
          localFile: deterministicBundlePath,
          remoteKey: bundleTarget.remoteKey,
          expectedSize: bundleTarget.expectedSize,
          expectedSha256: bundleTarget.expectedSha256,
          tmpVerifyDir,
          sleep,
          retryDelayMs,
        });
      }
      for (const obj of pendingR2Objects.filter((o) => o.kind === 'asset')) {
        await uploadAndVerifyR2Object({
          runAws,
          awsCreds,
          localFile: join(extractedDir, ...obj.relPath.split('/')),
          remoteKey: obj.remoteKey,
          expectedSize: obj.expectedSize,
          expectedSha256: obj.expectedSha256,
          tmpVerifyDir,
          sleep,
          retryDelayMs,
        });
      }
      const manifestTarget = pendingR2Objects.find((o) => o.kind === 'manifest');
      if (manifestTarget) {
        await uploadAndVerifyR2Object({
          runAws,
          awsCreds,
          localFile: join(extractedDir, 'release-artifacts-manifest.json'),
          remoteKey: manifestTarget.remoteKey,
          expectedSize: manifestTarget.expectedSize,
          expectedSha256: manifestTarget.expectedSha256,
          tmpVerifyDir,
          sleep,
          retryDelayMs,
        });
      }
      r2Result = { archived: true, r2Prefix: keyBase, uploadedCount: pendingR2Objects.length };
    }

    let githubResult;
    if (!hasGhCliHandler) {
      githubResult = { skipped: true, reason: 'missing_gh_token' };
    } else if (!ghNeedsUpload) {
      githubResult = { skipped: true, reason: 'already_archived', tag: release.githubTag, assetName: bundleAssetName };
    } else {
      githubResult = await archiveGitHubReleaseAsset({
        release,
        initialStatus: ghStatus,
        deterministicBundlePath,
        ghToken,
        runGh,
        ghEnv,
        fetchImpl,
        tmpVerifyDir,
        sleep,
        retryDelayMs,
      });
    }

    return {
      archived: true,
      version: release.version,
      r2: r2Result,
      github: githubResult,
    };
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = {};
  const requireNonEmpty = (flag, value) => {
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`empty_argument:${flag}`);
    }
    return value;
  };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--artifacts-dir' && i + 1 < rest.length) opts.artifactsDir = requireNonEmpty(arg, rest[++i]);
    else if (arg === '--out-dir' && i + 1 < rest.length) opts.transitionDir = requireNonEmpty(arg, rest[++i]);
    else if (arg === '--transition-dir' && i + 1 < rest.length) opts.transitionDir = requireNonEmpty(arg, rest[++i]);
    else if (arg === '--bundle' && i + 1 < rest.length) opts.bundlePath = requireNonEmpty(arg, rest[++i]);
    else if (arg === '--candidate-bundle' && i + 1 < rest.length) opts.candidateBundlePath = requireNonEmpty(arg, rest[++i]);
    else if (arg === '--r2-base-url' && i + 1 < rest.length) opts.r2BaseUrl = requireNonEmpty(arg, rest[++i]);
    else if (arg === '--r2-prefix' && i + 1 < rest.length) opts.r2Prefix = requireNonEmpty(arg, rest[++i]);
    else if (arg === '--r2-root-prefix' && i + 1 < rest.length) opts.r2RootPrefix = requireNonEmpty(arg, rest[++i]);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return { command, opts };
}

async function main() {
  const { command, opts } = parseArgs(process.argv.slice(2));
  if (command === 'prepare-dir') {
    const result = await prepareWindowsTransitionDir(opts);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (command === 'archive-remote') {
    const result = await archiveWindowsTransitionRemote(opts);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (command === 'verify') {
    const artifactsDir = resolve(opts.artifactsDir ?? 'server/controlled-node-artifacts');
    const transitionDir = resolve(opts.transitionDir ?? join(artifactsDir, WINDOWS_TRANSITION_ARCHIVE_SUBDIR));
    const result = verifyWindowsTransitionDir({ transitionDir });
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

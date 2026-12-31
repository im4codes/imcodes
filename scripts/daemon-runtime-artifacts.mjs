#!/usr/bin/env node
/**
 * Shared manifest, pruning, and verification helpers for the standalone
 * read-only Coding Daemon runtime bundle (`daemon-runtime/<os>-<arch>`).
 *
 * Reuses `node-exe-artifacts.mjs` for Node SHASUMS verification, SHA-256
 * hashing, and build version normalization so release provenance rules do not
 * drift across runtime artifacts.
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep, win32 as win32Path } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AZURE_ARTIFACT_SIGNING_PUBLISHER_ID, normalizeNodeExeBuildVersion, sha256File } from './node-exe-artifacts.mjs';
import {
  DAEMON_RUNTIME_EXCLUDED_PLATFORM_SDK_SCOPED_BASES,
  DAEMON_RUNTIME_MANIFEST_MAX_BYTES,
  DAEMON_RUNTIME_QODER_PRUNED_SUBDIRS,
  filterDaemonRuntimeOptionalDependencies,
  isExcludedDaemonRuntimePlatformSdkPackage,
  isIncludedDaemonRuntimeOptionalPeerPackage,
} from '../shared/daemon-runtime-packages.ts';
import { getOpenCodeBundleRelativePath } from '../shared/opencode-cli.ts';

export const DAEMON_RUNTIME_MANIFEST_SCHEMA_VERSION = 1;
export const DAEMON_RUNTIME_FILES_FILENAME = 'daemon-runtime.files.json';
export const DEFAULT_DAEMON_RUNTIME_NODE_VERSION = 'v24.16.0';
export const WINDOWS_ZIP_SCRIPT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'windows-zip-archive.ps1');
export const DAEMON_RUNTIME_SUPPORTED_TARGETS = Object.freeze([
  'linux-x64',
  'linux-arm64',
  'darwin-arm64',
  'darwin-x64',
  'win32-x64',
]);

export const DAEMON_RUNTIME_CRITICAL_ENTRIES = Object.freeze([
  'package/package.json',
  'package/config/default.yaml',
  'package/dist/src/index.js',
  'package/dist/src/cli.js',
  'package/dist/src/daemon/memory-mcp-bootstrap.js',
  'package/dist/src/context/embedding-worker-bootstrap.mjs',
  'package/dist/src/store/context-store-worker-bootstrap.mjs',
]);

const SHA256_RE = /^[a-f0-9]{64}$/;
const NODE_VERSION_RE = /^v\d+\.\d+\.\d+$/;
const ARCHIVE_FORMATS = new Set(['tar.gz', 'zip']);
const PERMISSION_RETRY_ERRORS = new Set(['EACCES', 'EPERM', 'ENOTEMPTY']);
const PRUNED_NON_RUNTIME_FILE_RE = /\.(?:d\.(?:[mc]?ts)|map|tsbuildinfo)$/i;
const PROTECTED_LICENSE_FILE_RE = /^(?:license|notice)/i;
export const ARCHIVE_COMMAND_MAX_BUFFER = 64 * 1024 * 1024;

function shouldPruneNonRuntimeNodeModulesFile(fileName) {
  if (PROTECTED_LICENSE_FILE_RE.test(fileName)) return false;
  return PRUNED_NON_RUNTIME_FILE_RE.test(fileName);
}

/**
 * Force-remove a directory tree even if Windows `.zip` extraction or tool caches
 * left read-only (`0o555`/`0o444`) entries behind. Never follows or chmods symlinks.
 */
export function removeDirForceSync(targetDir) {
  try {
    rmSync(targetDir, { recursive: true, force: true });
    return;
  } catch (err) {
    if (!PERMISSION_RETRY_ERRORS.has(err?.code)) {
      throw err;
    }
  }

  let rootStat;
  try {
    rootStat = lstatSync(targetDir);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    rmSync(targetDir, { force: true });
    return;
  }

  const stack = [targetDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let lst;
    try {
      lst = lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      throw err;
    }
    if (lst.isSymbolicLink()) continue;
    if (lst.isDirectory()) {
      if (process.platform !== 'win32') {
        chmodSync(cur, (lst.mode & 0o777) | 0o700);
      }
      for (const name of readdirSync(cur)) {
        stack.push(join(cur, name));
      }
    } else if (lst.isFile() && (lst.mode & 0o200) === 0) {
      chmodSync(cur, (lst.mode & 0o777) | 0o200);
    }
  }

  rmSync(targetDir, { recursive: true, force: true });
}

const ONNXRUNTIME_GPU_STRIP_RULES = Object.freeze([
  {
    os: 'linux',
    arch: 'x64',
    files: ['libonnxruntime_providers_cuda.so', 'libonnxruntime_providers_tensorrt.so'],
  },
  // DirectML.dll stays untouched because onnxruntime.dll imports it statically.
  { os: 'win32', arch: 'x64', files: ['dxcompiler.dll', 'dxil.dll'] },
  { os: 'win32', arch: 'arm64', files: ['dxcompiler.dll', 'dxil.dll'] },
]);

const BUN_PTY_TARGET_BINARIES = Object.freeze({
  'darwin-arm64': new Set(['librust_pty_arm64.dylib']),
  'darwin-x64': new Set(['librust_pty.dylib']),
  'linux-x64': new Set(['librust_pty.so', 'librust_pty_musl.so']),
  'linux-arm64': new Set(['librust_pty_arm64.so', 'librust_pty_arm64_musl.so']),
  'win32-x64': new Set(['rust_pty.dll']),
  'win32-arm64': new Set(['rust_pty_arm64.dll']),
});

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Parse and validate target OS/arch into a canonical descriptor.
 */
export function parseDaemonRuntimeTarget(osOrTriple, maybeArch) {
  let os = osOrTriple;
  let arch = maybeArch;
  if (typeof osOrTriple === 'string' && !maybeArch && osOrTriple.includes('-')) {
    const [parsedOs, parsedArch, ...rest] = osOrTriple.split('-');
    if (rest.length > 0) throw new Error(`unsupported daemon-runtime target: ${osOrTriple}`);
    os = parsedOs;
    arch = parsedArch;
  }
  const target = `${os}-${arch}`;
  if (!DAEMON_RUNTIME_SUPPORTED_TARGETS.includes(target)) {
    throw new Error(`unsupported daemon-runtime target: ${target}`);
  }
  const isWindows = os === 'win32';
  return Object.freeze({
    os,
    arch,
    target,
    isWindows,
    archiveFormat: isWindows ? 'zip' : 'tar.gz',
    nodeRelativePath: isWindows ? 'node.exe' : 'bin/node',
    opencodeRelativePath: getOpenCodeBundleRelativePath(os),
  });
}

const PRUNED_NPM_DIR_NAMES = new Set([
  'docs',
  'doc',
  'man',
  'changelogs',
  'changelog',
  'test',
  'tests',
  '__tests__',
  'tap-snapshots',
  '.github',
  '.bin',
]);

const PRUNED_NPM_EXACT_FILE_NAMES = new Set([
  '.npmignore',
  '.eslintrc',
  '.eslintrc.json',
  '.eslintrc.js',
  '.eslintrc.cjs',
  '.editorconfig',
]);

/**
 * Check whether an entry inside a bundled `npm` tree is non-runtime documentation,
 * test fixtures, or source maps that can be safely omitted from `daemon-runtime`.
 */
export function shouldPruneNpmEntry(name, isDirectory) {
  const lower = String(name).toLowerCase();
  if (isDirectory) {
    return PRUNED_NPM_DIR_NAMES.has(lower);
  }
  return PRUNED_NPM_EXACT_FILE_NAMES.has(lower)
    || lower.endsWith('.md')
    || lower.endsWith('.markdown')
    || lower.endsWith('.map')
    || lower.endsWith('.tsbuildinfo');
}

/**
 * Canonical relative POSIX paths for bundled `npm`/`npx` inside `daemon-runtime/<os>-<arch>`.
 */
export function resolveTargetNpmToolchainPaths(target) {
  const npmDirRelativePath = target.isWindows ? 'node_modules/npm' : 'lib/node_modules/npm';
  const npmWrapperRelativePath = target.isWindows ? 'npm.cmd' : 'bin/npm';
  const npxWrapperRelativePath = target.isWindows ? 'npx.cmd' : 'bin/npx';
  const npmPackageJsonRelativePath = `${npmDirRelativePath}/package.json`;
  const npmCliRelativePath = `${npmDirRelativePath}/bin/npm-cli.js`;
  const npxCliRelativePath = `${npmDirRelativePath}/bin/npx-cli.js`;
  return Object.freeze({
    npmDirRelativePath,
    npmWrapperRelativePath,
    npxWrapperRelativePath,
    npmPackageJsonRelativePath,
    npmCliRelativePath,
    npxCliRelativePath,
    requiredEntries: Object.freeze([
      npmPackageJsonRelativePath,
      npmCliRelativePath,
      npxCliRelativePath,
      npmWrapperRelativePath,
      npxWrapperRelativePath,
    ]),
  });
}

/** Build a self-contained Windows `.cmd` wrapper pointing directly at bundled `node.exe`. */
export function buildBundledWindowsCmdWrapper(cliScriptName) {
  if (cliScriptName !== 'npm-cli.js' && cliScriptName !== 'npx-cli.js') {
    throw new Error(`unsupported bundled npm CLI script: ${cliScriptName}`);
  }
  return [
    '@ECHO off',
    'SETLOCAL',
    'IF EXIST "%~dp0node.exe" GOTO :use_bundled',
    `node.exe "%~dp0\\node_modules\\npm\\bin\\${cliScriptName}" %*`,
    'GOTO :done',
    ':use_bundled',
    `"%~dp0node.exe" "%~dp0\\node_modules\\npm\\bin\\${cliScriptName}" %*`,
    ':done',
    'EXIT /B %ERRORLEVEL%',
    '',
  ].join('\r\n');
}

/** Build a symlink-free POSIX shell wrapper pointing directly at sibling `node`. */
export function buildBundledPosixShWrapper(cliScriptName) {
  if (cliScriptName !== 'npm-cli.js' && cliScriptName !== 'npx-cli.js') {
    throw new Error(`unsupported bundled npm CLI script: ${cliScriptName}`);
  }
  return [
    '#!/bin/sh',
    'set -eu',
    'case "$0" in',
    '  */*) basedir=$(CDPATH=\'\' cd -- "${0%/*}" && pwd) ;;',
    '  *) basedir=$(pwd) ;;',
    'esac',
    'if [ -x "$basedir/node" ]; then',
    `  exec "$basedir/node" "$basedir/../lib/node_modules/npm/bin/${cliScriptName}" "$@"`,
    'fi',
    `exec node "$basedir/../lib/node_modules/npm/bin/${cliScriptName}" "$@"`,
    '',
  ].join('\n');
}

/** Build a self-contained Windows `bin/imcodes.cmd` wrapper pointing directly at bundled `node.exe` and `package/dist/src/index.js`. */
export function buildBundledImcodesWindowsCmdWrapper() {
  return [
    '@ECHO off',
    'SETLOCAL',
    'IF EXIST "%~dp0..\\node.exe" GOTO :use_root_node',
    'IF EXIST "%~dp0node.exe" GOTO :use_bin_node',
    'node.exe "%~dp0..\\package\\dist\\src\\index.js" %*',
    'GOTO :done',
    ':use_root_node',
    '"%~dp0..\\node.exe" "%~dp0..\\package\\dist\\src\\index.js" %*',
    'GOTO :done',
    ':use_bin_node',
    '"%~dp0node.exe" "%~dp0..\\package\\dist\\src\\index.js" %*',
    ':done',
    'EXIT /B %ERRORLEVEL%',
    '',
  ].join('\r\n');
}

/** Build a symlink-free POSIX `bin/imcodes` wrapper pointing directly at sibling `node` and `package/dist/src/index.js`. */
export function buildBundledImcodesPosixShWrapper() {
  return [
    '#!/bin/sh',
    'set -eu',
    'case "$0" in',
    '  */*) basedir=$(CDPATH=\'\' cd -- "${0%/*}" && pwd) ;;',
    '  *) basedir=$(pwd) ;;',
    'esac',
    'rootdir=$(CDPATH=\'\' cd -- "$basedir/.." && pwd)',
    'if ! command -v tmux >/dev/null 2>&1 && [ -f "$rootdir/../bin/tmux" ] && [ -x "$rootdir/../bin/tmux" ]; then',
    '  bundled_bin=$(CDPATH=\'\' cd -- "$rootdir/../bin" && pwd)',
    '  case ":${PATH:-}:" in',
    '    *":$bundled_bin:"*) ;;',
    '    *) PATH="$bundled_bin${PATH:+:$PATH}"; export PATH ;;',
    '  esac',
    '  if [ -d "$rootdir/../terminfo" ]; then',
    '    bundled_terminfo=$(CDPATH=\'\' cd -- "$rootdir/../terminfo" && pwd)',
    '    case ":${TERMINFO_DIRS:-}:" in',
    '      *":$bundled_terminfo:"*) ;;',
    '      *) TERMINFO_DIRS="$bundled_terminfo${TERMINFO_DIRS:+:$TERMINFO_DIRS}"; export TERMINFO_DIRS ;;',
    '    esac',
    '    case ":${TERMINFO_DIRS:-}:" in',
    '      *":/usr/share/terminfo:"*) ;;',
    '      *) TERMINFO_DIRS="${TERMINFO_DIRS}:/usr/share/terminfo"; export TERMINFO_DIRS ;;',
    '    esac',
    '  fi',
    'fi',
    'if [ -x "$basedir/node" ]; then',
    '  exec "$basedir/node" "$rootdir/package/dist/src/index.js" "$@"',
    'fi',
    'exec node "$rootdir/package/dist/src/index.js" "$@"',
    '',
  ].join('\n');
}

/**
 * Copy and prune a verified `npm` installation into `destNpmDir`, stripping docs/tests/markdown
 * and refusing/skipping any symbolic links, special files, or escaping entry names.
 */
export function copyAndPruneNpmDir(sourceNpmDir, destNpmDir) {
  const sourceStat = lstatSync(sourceNpmDir);
  if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
    throw new Error(`bundled npm source must be a regular directory: ${sourceNpmDir}`);
  }
  const sourceReal = realpathSync(sourceNpmDir);
  const sourcePrefix = sourceReal.endsWith(sep) ? sourceReal : sourceReal + sep;
  removeDirForceSync(destNpmDir);
  mkdirSync(destNpmDir, { recursive: true });

  let bytesPruned = 0;
  let symlinksSkipped = 0;
  let filesCopied = 0;

  const measureTree = (absPath) => {
    const lst = lstatSync(absPath);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      bytesPruned += lst.size;
      return;
    }
    for (const child of readdirSync(absPath)) {
      measureTree(join(absPath, child));
    }
  };

  const walkCopy = (srcDir, dstDir, relPrefix) => {
    const names = readdirSync(srcDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      if (name === '.' || name === '..' || name.includes('\0') || name.includes('/') || name.includes('\\')) {
        throw new Error(`unsafe bundled npm entry name: ${relPrefix ? `${relPrefix}/${name}` : name}`);
      }
      const srcChild = join(srcDir, name);
      const dstChild = join(dstDir, name);
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      sanitizeBundleRelativePath(relPosix);

      const lst = lstatSync(srcChild);
      if (lst.isSymbolicLink()) {
        symlinksSkipped += 1;
        bytesPruned += lst.size;
        continue;
      }
      if (lst.isDirectory()) {
        if (shouldPruneNpmEntry(name, true)) {
          measureTree(srcChild);
          continue;
        }
        const realChild = realpathSync(srcChild);
        if (realChild !== sourceReal && !realChild.startsWith(sourcePrefix)) {
          throw new Error(`bundled npm directory escapes root: ${relPosix}`);
        }
        mkdirSync(dstChild, { recursive: true });
        walkCopy(srcChild, dstChild, relPosix);
        continue;
      }
      if (!lst.isFile()) {
        throw new Error(`bundled npm contains unsupported non-regular entry: ${relPosix}`);
      }
      if (shouldPruneNpmEntry(name, false)) {
        bytesPruned += lst.size;
        continue;
      }
      const realFile = realpathSync(srcChild);
      if (!realFile.startsWith(sourcePrefix)) {
        throw new Error(`bundled npm file escapes root: ${relPosix}`);
      }
      copyFileSync(srcChild, dstChild);
      filesCopied += 1;
    }
  };

  walkCopy(sourceReal, destNpmDir, '');
  for (const requiredRel of ['package.json', 'bin/npm-cli.js', 'bin/npx-cli.js']) {
    const abs = join(destNpmDir, ...requiredRel.split('/'));
    if (!existsSync(abs) || lstatSync(abs).isSymbolicLink() || !lstatSync(abs).isFile()) {
      throw new Error(`pruned bundled npm is missing required file: ${requiredRel}`);
    }
  }
  return { filesCopied, bytesPruned, symlinksSkipped };
}

/**
 * Validate and normalize a bundle-relative POSIX path, rejecting traversal or control bytes.
 */
export function sanitizeBundleRelativePath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw new Error('bundle relative path must be a non-empty string');
  }
  if (relPath.includes('\0') || /[\r\n]/.test(relPath) || relPath.includes('\\')) {
    throw new Error(`unsafe bundle relative path: ${relPath}`);
  }
  if (relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath) || relPath.endsWith('/')) {
    throw new Error(`bundle relative path must stay relative without trailing slash: ${relPath}`);
  }
  const segments = relPath.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error(`bundle relative path contains invalid segment: ${relPath}`);
  }
  return relPath;
}

/**
 * Allowed `@img/*` subpackages for a given target triple (standard glibc on Linux).
 */
export function allowedImgSubpackagesForTarget(target) {
  return new Set([
    'colour',
    `sharp-${target.os}-${target.arch}`,
    `sharp-libvips-${target.os}-${target.arch}`,
  ]);
}

function isMuslPackageName(name) {
  return name.includes('linuxmusl') || name.endsWith('-musl');
}

function extractLockPackageName(lockKey) {
  const idx = lockKey.lastIndexOf('node_modules/');
  if (idx === -1) return null;
  return lockKey.slice(idx + 'node_modules/'.length);
}

/**
 * Determine whether a `package-lock.json` `packages` entry belongs in a
 * production `daemon-runtime` bundle for `target`.
 */
export function shouldKeepPackageLockEntry(lockKey, pkgMeta, target) {
  if (typeof lockKey !== 'string' || !lockKey.startsWith('node_modules/')) return false;
  if (!pkgMeta || typeof pkgMeta !== 'object') return false;
  if (pkgMeta.link === true) return false;

  const pkgName = extractLockPackageName(lockKey);
  if (!pkgName) return false;
  const isIncludedOptionalPeer = isIncludedDaemonRuntimeOptionalPeerPackage(pkgName);
  if (!isIncludedOptionalPeer && (pkgMeta.dev === true || pkgMeta.devOptional === true)) return false;
  if (isMuslPackageName(pkgName)) return false;
  if (isExcludedDaemonRuntimePlatformSdkPackage(pkgName)) return false;

  if (Array.isArray(pkgMeta.os) && pkgMeta.os.length > 0 && !pkgMeta.os.includes(target.os)) {
    return false;
  }
  if (Array.isArray(pkgMeta.cpu) && pkgMeta.cpu.length > 0 && !pkgMeta.cpu.includes(target.arch)) {
    return false;
  }

  if (pkgName.startsWith('@img/')) {
    const subName = pkgName.slice('@img/'.length);
    return allowedImgSubpackagesForTarget(target).has(subName);
  }

  return true;
}

/**
 * Trim staged `node_modules` down to target OS/arch production assets.
 * Operates ONLY on the staged destination directory, never repo `node_modules`.
 */
export function pruneStagedNodeModulesForTarget(nodeModulesDir, target, options = {}) {
  const hostOs = options.hostOs ?? process.platform;
  const hostArch = options.hostArch ?? process.arch;
  let bytesRemoved = 0;

  let nmStat;
  try {
    nmStat = lstatSync(nodeModulesDir);
  } catch {
    return { bytesRemoved: 0 };
  }
  if (nmStat.isSymbolicLink() || !nmStat.isDirectory()) {
    return { bytesRemoved: 0 };
  }
  const nodeModulesReal = realpathSync(nodeModulesDir);
  const nodeModulesRealPrefix = nodeModulesReal.endsWith(sep) ? nodeModulesReal : nodeModulesReal + sep;

  const isRealPathContained = (realPath) => realPath === nodeModulesReal || realPath.startsWith(nodeModulesRealPrefix);

  const isContainedRealDir = (absPath) => {
    try {
      const lst = lstatSync(absPath);
      if (lst.isSymbolicLink() || !lst.isDirectory()) return false;
      return isRealPathContained(realpathSync(absPath));
    } catch {
      return false;
    }
  };

  const isContainedRealFile = (absPath) => {
    try {
      const lst = lstatSync(absPath);
      if (lst.isSymbolicLink() || !lst.isFile()) return false;
      return isRealPathContained(realpathSync(absPath));
    } catch {
      return false;
    }
  };

  const measureAndRemove = (absPath) => {
    let rootLst;
    try {
      rootLst = lstatSync(absPath);
    } catch {
      return;
    }
    // Never follow or traverse symlinks whose parent directory resolved outside `nodeModulesDir`.
    if (!isContainedRealDir(dirname(absPath))) return;
    if (rootLst.isSymbolicLink()) {
      bytesRemoved += rootLst.size;
      removeDirForceSync(absPath);
      return;
    }
    if (!isRealPathContained(realpathSync(absPath))) return;

    const stack = [absPath];
    while (stack.length > 0) {
      const cur = stack.pop();
      const lst = lstatSync(cur);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        bytesRemoved += lst.size;
      } else {
        for (const name of readdirSync(cur)) stack.push(join(cur, name));
      }
    }
    removeDirForceSync(absPath);
  };

  // 1. Remove symlinks and build/cache artifacts (.bin, transformers .cache).
  measureAndRemove(join(nodeModulesDir, '.bin'));
  measureAndRemove(join(nodeModulesDir, '@huggingface', 'transformers', '.cache'));

  // 2. Keep only target @img/* packages (top-level and nested under transformers).
  const allowedImg = allowedImgSubpackagesForTarget(target);
  for (const imgRoot of [
    join(nodeModulesDir, '@img'),
    join(nodeModulesDir, '@huggingface', 'transformers', 'node_modules', '@img'),
  ]) {
    if (!isContainedRealDir(imgRoot)) continue;
    for (const entry of readdirSync(imgRoot)) {
      if (!allowedImg.has(entry)) measureAndRemove(join(imgRoot, entry));
    }
  }

  // 3. Prune onnxruntime-node to target OS/arch + CPU-only execution providers.
  const onnxRoot = join(nodeModulesDir, 'onnxruntime-node');
  if (isContainedRealDir(onnxRoot)) {
    const binRoot = join(onnxRoot, 'bin');
    if (isContainedRealDir(binRoot)) {
      for (const napiDir of readdirSync(binRoot).filter((name) => name.startsWith('napi-v'))) {
        const napiPath = join(binRoot, napiDir);
        if (!isContainedRealDir(napiPath)) continue;
        for (const osEntry of readdirSync(napiPath)) {
          const osPath = join(napiPath, osEntry);
          if (!isContainedRealDir(osPath)) continue;
          if (osEntry !== target.os) {
            measureAndRemove(osPath);
            continue;
          }
          for (const archEntry of readdirSync(osPath)) {
            const archPath = join(osPath, archEntry);
            if (!isContainedRealDir(archPath)) continue;
            if (archEntry !== target.arch) {
              measureAndRemove(archPath);
              continue;
            }
            for (const rule of ONNXRUNTIME_GPU_STRIP_RULES) {
              if (rule.os === target.os && rule.arch === target.arch) {
                for (const fileName of rule.files) measureAndRemove(join(archPath, fileName));
              }
            }
          }
        }
      }
    }
    const installMetaPath = join(onnxRoot, 'script', 'install-metadata.js');
    if (isContainedRealFile(installMetaPath)) {
      const before = readFileSync(installMetaPath, 'utf8');
      const after = before.replace(/'linux\/x64':\s*\['cuda12'\]/g, "'linux/x64': []");
      if (before !== after) writeFileSync(installMetaPath, after);
    }
    const onnxPkgPath = join(onnxRoot, 'package.json');
    if (isContainedRealFile(onnxPkgPath)) {
      const pkg = JSON.parse(readFileSync(onnxPkgPath, 'utf8'));
      const noop = 'echo "imcodes: standalone daemon-runtime, install skipped"';
      let changed = false;
      if (pkg.scripts?.install && pkg.scripts.install !== noop) {
        pkg.scripts.install = noop;
        changed = true;
      }
      if (pkg.scripts?.postinstall && pkg.scripts.postinstall !== noop) {
        pkg.scripts.postinstall = noop;
        changed = true;
      }
      if (changed) writeFileSync(onnxPkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
    }
  }

  // 4. Trim onnxruntime-web browser payloads (daemon uses onnxruntime-node only).
  //    Declaration/map/tsbuildinfo files (including `.map` under dist/) are handled
  //    by the unified regular-file pass below so directories, symlinks, and
  //    LICENSE*/NOTICE* files are never removed by suffix alone.
  const ortWebDist = join(nodeModulesDir, 'onnxruntime-web', 'dist');
  if (isContainedRealDir(ortWebDist)) {
    for (const fileName of readdirSync(ortWebDist)) {
      if (
        fileName.endsWith('.wasm')
        || fileName.startsWith('ort.all.')
        || fileName.startsWith('ort.webgl.')
      ) {
        measureAndRemove(join(ortWebDist, fileName));
      }
    }
  }

  // 5. Prune node-pty foreign prebuilds (and mismatched host build dir if cross-targeting).
  const nodePtyRoot = join(nodeModulesDir, 'node-pty');
  if (isContainedRealDir(nodePtyRoot)) {
    const prebuildsDir = join(nodePtyRoot, 'prebuilds');
    if (isContainedRealDir(prebuildsDir)) {
      for (const entry of readdirSync(prebuildsDir)) {
        if (entry !== target.target) measureAndRemove(join(prebuildsDir, entry));
      }
    }
    if (hostOs !== target.os || hostArch !== target.arch) {
      measureAndRemove(join(nodePtyRoot, 'build'));
    }
  }

  // 6. Prune bun-pty foreign native binaries in rust-pty/target/release.
  const bunPtyReleaseDir = join(nodeModulesDir, 'bun-pty', 'rust-pty', 'target', 'release');
  const allowedBunPtyBinaries = BUN_PTY_TARGET_BINARIES[target.target];
  if (allowedBunPtyBinaries && isContainedRealDir(bunPtyReleaseDir)) {
    for (const entry of readdirSync(bunPtyReleaseDir)) {
      if (/\.(?:dylib|so|dll)$/i.test(entry) && !allowedBunPtyBinaries.has(entry)) {
        measureAndRemove(join(bunPtyReleaseDir, entry));
      }
    }
  }

  // 7. Recursively strip optional platform-native Claude/Copilot SDK subpackages and their
  //    optionalDependencies declarations at arbitrary nesting depths.
  const excludedBasePrefixes = DAEMON_RUNTIME_EXCLUDED_PLATFORM_SDK_SCOPED_BASES.map((base) => `${base}-`);
  const stripExcludedOptionalDepsFromPackageJson = (pkgDir) => {
    const pkgJsonPath = join(pkgDir, 'package.json');
    if (!isContainedRealFile(pkgJsonPath)) return;
    const raw = readFileSync(pkgJsonPath, 'utf8');
    if (!excludedBasePrefixes.some((prefix) => raw.includes(prefix))) return;
    const pkg = JSON.parse(raw);
    const filteredOptionalDeps = filterDaemonRuntimeOptionalDependencies(pkg.optionalDependencies);
    if (!filteredOptionalDeps) return;
    const prevKeys = Object.keys(pkg.optionalDependencies ?? {});
    const nextKeys = Object.keys(filteredOptionalDeps);
    if (prevKeys.length !== nextKeys.length) {
      pkg.optionalDependencies = filteredOptionalDeps;
      writeFileSync(pkgJsonPath, `${JSON.stringify(pkg, null, 2)}\n`);
    }
  };

  const pruneNonRuntimeFileIfEligible = (filePath, fileName) => {
    if (shouldPruneNonRuntimeNodeModulesFile(fileName) && isContainedRealFile(filePath)) {
      measureAndRemove(filePath);
    }
  };

  const pruneNonRuntimeFilesInPackage = (pkgDir) => {
    if (!isContainedRealDir(pkgDir)) return;
    const stack = [pkgDir];
    while (stack.length > 0) {
      const curDir = stack.pop();
      for (const name of readdirSync(curDir)) {
        // Nested node_modules are walked via walkStagedNodeModules so excluded
        // platform SDK packages and containment checks run consistently.
        if (curDir === pkgDir && name === 'node_modules') continue;
        const childPath = join(curDir, name);
        let lst;
        try {
          lst = lstatSync(childPath);
        } catch {
          continue;
        }
        if (lst.isSymbolicLink()) continue;
        if (lst.isDirectory()) {
          if (isContainedRealDir(childPath)) stack.push(childPath);
          continue;
        }
        if (lst.isFile()) {
          pruneNonRuntimeFileIfEligible(childPath, name);
        }
      }
    }
  };

  const walkStagedNodeModules = (nmDir) => {
    if (!isContainedRealDir(nmDir)) return;

    const visitPackageDir = (pkgName, pkgDir) => {
      if (!isContainedRealDir(pkgDir)) return;
      if (isExcludedDaemonRuntimePlatformSdkPackage(pkgName)) {
        measureAndRemove(pkgDir);
        return;
      }
      if (pkgName === '@qoder-ai/qoder-agent-sdk') {
        for (const relSubdir of DAEMON_RUNTIME_QODER_PRUNED_SUBDIRS) {
          measureAndRemove(join(pkgDir, ...relSubdir.split('/')));
        }
      }
      stripExcludedOptionalDepsFromPackageJson(pkgDir);
      pruneNonRuntimeFilesInPackage(pkgDir);
      walkStagedNodeModules(join(pkgDir, 'node_modules'));
    };

    for (const entry of readdirSync(nmDir)) {
      if (entry === '.bin' || entry === '.cache') continue;
      const entryPath = join(nmDir, entry);
      let entryLst;
      try {
        entryLst = lstatSync(entryPath);
      } catch {
        continue;
      }
      if (entryLst.isSymbolicLink()) continue;
      if (entryLst.isFile()) {
        pruneNonRuntimeFileIfEligible(entryPath, entry);
        continue;
      }
      if (!entryLst.isDirectory() || !isContainedRealDir(entryPath)) continue;
      if (entry.startsWith('@')) {
        for (const subEntry of readdirSync(entryPath)) {
          const subPath = join(entryPath, subEntry);
          let subLst;
          try {
            subLst = lstatSync(subPath);
          } catch {
            continue;
          }
          if (subLst.isSymbolicLink()) continue;
          if (subLst.isFile()) {
            pruneNonRuntimeFileIfEligible(subPath, subEntry);
            continue;
          }
          if (subLst.isDirectory()) {
            visitPackageDir(`${entry}/${subEntry}`, subPath);
          }
        }
      } else {
        visitPackageDir(entry, entryPath);
      }
    }
  };

  walkStagedNodeModules(nodeModulesDir);

  return { bytesRemoved };
}

/**
 * Walk `bundleRoot` deterministically, disallowing symlinks and collecting
 * relative POSIX paths, byte sizes, SHA-256 digests, and POSIX executable flags.
 */
export async function collectBundleFileEntries(bundleRoot, options = {}) {
  const ignoreRelativePaths = new Set(options.ignoreRelativePaths ?? [DAEMON_RUNTIME_FILES_FILENAME]);
  const rootReal = realpathSync(resolve(bundleRoot));
  const rootPrefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  const pending = [];

  const walk = (dirAbs, relPrefix) => {
    const names = readdirSync(dirAbs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      const childAbs = join(dirAbs, name);
      const lst = lstatSync(childAbs);
      if (lst.isSymbolicLink()) {
        throw new Error(`daemon-runtime bundle must not contain symbolic links: ${join(relPrefix, name)}`);
      }
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      if (lst.isDirectory()) {
        walk(childAbs, relPosix);
        continue;
      }
      if (!lst.isFile()) {
        throw new Error(`daemon-runtime bundle contains unsupported non-regular entry: ${relPosix}`);
      }
      sanitizeBundleRelativePath(relPosix);
      if (ignoreRelativePaths.has(relPosix)) continue;
      if (!realpathSync(childAbs).startsWith(rootPrefix)) {
        throw new Error(`daemon-runtime bundle entry escapes root: ${relPosix}`);
      }
      pending.push({
        absPath: childAbs,
        path: relPosix,
        size: lst.size,
        executable: (lst.mode & 0o111) !== 0,
      });
    }
  };

  walk(rootReal, '');
  const collected = new Array(pending.length);
  const workerCount = Math.max(1, Math.min(options.concurrency ?? 16, pending.length || 1));
  let nextIndex = 0;
  const worker = async () => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= pending.length) return;
      const item = pending[idx];
      collected[idx] = {
        path: item.path,
        size: item.size,
        sha256: await sha256File(item.absPath),
        executable: item.executable,
      };
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  collected.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return collected;
}

/**
 * Build the bundle-internal `daemon-runtime.files.json` document describing
 * target, entrypoint, toolchain provenance, build metadata, and tracked files.
 */
export async function createDaemonRuntimeFilesDocument({
  bundleRoot,
  os,
  arch,
  nodeVersion,
  nodeProvider = 'official-node',
  nodeArchive,
  nodeArchiveSha256,
  nodeBinarySha256,
  buildCommit,
  buildVersion,
  requireNpmToolchain = false,
  requireOpencode = false,
}) {
  const target = parseDaemonRuntimeTarget(os, arch);
  if (typeof nodeVersion !== 'string' || !NODE_VERSION_RE.test(nodeVersion)) {
    throw new Error('invalid daemon-runtime Node version');
  }
  if (typeof buildCommit !== 'string' || !/^[a-f0-9]{7,64}$/.test(buildCommit.trim())) {
    throw new Error('invalid daemon-runtime build commit');
  }
  const normalizedBuildVersion = normalizeNodeExeBuildVersion(buildVersion);
  if (nodeProvider === 'official-node') {
    if (typeof nodeArchive !== 'string' || basename(nodeArchive) !== nodeArchive || !nodeArchive.length) {
      throw new Error('official-node provenance requires nodeArchive basename');
    }
    if (typeof nodeArchiveSha256 !== 'string' || !SHA256_RE.test(nodeArchiveSha256)) {
      throw new Error('official-node provenance requires lowercase nodeArchiveSha256');
    }
  } else if (nodeProvider === 'local-node-bin') {
    if (typeof nodeBinarySha256 !== 'string' || !SHA256_RE.test(nodeBinarySha256)) {
      throw new Error('local-node-bin provenance requires nodeBinarySha256');
    }
  } else {
    throw new Error(`unsupported daemon-runtime nodeProvider: ${nodeProvider}`);
  }

  const files = await collectBundleFileEntries(bundleRoot, {
    ignoreRelativePaths: [DAEMON_RUNTIME_FILES_FILENAME],
  });
  const totalUncompressedBytes = files.reduce((sum, entry) => sum + entry.size, 0);
  const filesByPath = new Set(files.map((entry) => entry.path));
  const filesByPathMap = new Map(files.map((entry) => [entry.path, entry]));
  for (const required of [target.nodeRelativePath, ...DAEMON_RUNTIME_CRITICAL_ENTRIES]) {
    if (!filesByPath.has(required)) {
      throw new Error(`daemon-runtime bundle missing required entry: ${required}`);
    }
  }
  const npmPaths = resolveTargetNpmToolchainPaths(target);
  const hasAnyNpmArtifact = npmPaths.requiredEntries.some((rel) => filesByPath.has(rel));
  if (requireNpmToolchain || hasAnyNpmArtifact) {
    for (const required of npmPaths.requiredEntries) {
      if (!filesByPath.has(required)) {
        throw new Error(`daemon-runtime bundle missing required npm toolchain entry: ${required}`);
      }
    }
    if (!target.isWindows && process.platform !== 'win32') {
      for (const wrapper of [npmPaths.npmWrapperRelativePath, npmPaths.npxWrapperRelativePath]) {
        if (!filesByPathMap.get(wrapper)?.executable) {
          throw new Error(`daemon-runtime npm wrapper lost executable bit: ${wrapper}`);
        }
      }
    }
  }

  const opencodeEntry = filesByPathMap.get(target.opencodeRelativePath);
  if (requireOpencode && !opencodeEntry) {
    throw new Error(`daemon-runtime bundle missing required opencode binary: ${target.opencodeRelativePath}`);
  }
  if (opencodeEntry) {
    if (opencodeEntry.size <= 0) {
      throw new Error(`daemon-runtime opencode binary is empty: ${target.opencodeRelativePath}`);
    }
    if (!target.isWindows && process.platform !== 'win32' && !opencodeEntry.executable) {
      throw new Error(`daemon-runtime opencode binary lost executable bit: ${target.opencodeRelativePath}`);
    }
  }

  return {
    schemaVersion: DAEMON_RUNTIME_MANIFEST_SCHEMA_VERSION,
    target: { os: target.os, arch: target.arch },
    entrypoint: {
      node: target.nodeRelativePath,
      script: 'package/dist/src/index.js',
    },
    toolchain: {
      nodeVersion,
      nodeProvider,
      ...(nodeArchive ? { nodeArchive, nodeArchiveSha256 } : {}),
      ...(nodeBinarySha256 ? { nodeBinarySha256 } : {}),
    },
    build: {
      commit: buildCommit.trim(),
      version: normalizedBuildVersion,
    },
    totalUncompressedBytes,
    fileCount: files.length,
    files,
  };
}

/**
 * Build runtime `daemon-runtime.files.json` and top-level `.manifest.json`.
 */
export async function createDaemonRuntimeManifest({
  bundleRoot,
  archivePath,
  os,
  arch,
  nodeVersion,
  nodeProvider = 'official-node',
  nodeArchive,
  nodeArchiveSha256,
  nodeBinarySha256,
  buildCommit,
  buildVersion,
  authenticodeSignerSha256,
  authenticodeSignerIdentity,
  macosSigningIdentitySha1,
  requireNpmToolchain = false,
  requireOpencode = false,
  filesDocument: precomputedFilesDocument,
}) {
  const target = parseDaemonRuntimeTarget(os, arch);
  if (authenticodeSignerSha256 !== undefined
    && (typeof authenticodeSignerSha256 !== 'string' || !SHA256_RE.test(authenticodeSignerSha256))) {
    throw new Error('invalid Authenticode signer SHA-256');
  }
  if (authenticodeSignerIdentity !== undefined && authenticodeSignerIdentity !== AZURE_ARTIFACT_SIGNING_PUBLISHER_ID) {
    throw new Error('invalid Authenticode signer identity');
  }
  if (macosSigningIdentitySha1 !== undefined
    && (typeof macosSigningIdentitySha1 !== 'string' || !/^[a-f0-9]{40}$/i.test(macosSigningIdentitySha1))) {
    throw new Error('invalid macOS signing identity SHA-1');
  }

  let filesDocument;
  if (precomputedFilesDocument) {
    const expectedVersion = normalizeNodeExeBuildVersion(buildVersion);
    const expectedCommit = typeof buildCommit === 'string' ? buildCommit.trim() : '';
    if (
      !isRecord(precomputedFilesDocument)
      || precomputedFilesDocument.target?.os !== target.os
      || precomputedFilesDocument.target?.arch !== target.arch
      || precomputedFilesDocument.toolchain?.nodeVersion !== nodeVersion
      || precomputedFilesDocument.toolchain?.nodeProvider !== nodeProvider
      || precomputedFilesDocument.build?.commit !== expectedCommit
      || precomputedFilesDocument.build?.version !== expectedVersion
    ) {
      throw new Error('precomputed filesDocument metadata does not match manifest arguments');
    }
    filesDocument = precomputedFilesDocument;
  } else {
    filesDocument = await createDaemonRuntimeFilesDocument({
      bundleRoot,
      os: target.os,
      arch: target.arch,
      nodeVersion,
      nodeProvider,
      nodeArchive,
      nodeArchiveSha256,
      nodeBinarySha256,
      buildCommit,
      buildVersion,
      requireNpmToolchain: requireNpmToolchain === true,
      requireOpencode: requireOpencode === true,
    });
  }

  const archiveStat = await stat(archivePath);
  if (!archiveStat.isFile() || archiveStat.size <= 0) {
    throw new Error(`daemon-runtime archive is missing or empty: ${archivePath}`);
  }
  const manifest = {
    schemaVersion: DAEMON_RUNTIME_MANIFEST_SCHEMA_VERSION,
    artifact: {
      fileName: basename(archivePath),
      format: target.archiveFormat,
      os: target.os,
      arch: target.arch,
      size: archiveStat.size,
      sha256: await sha256File(archivePath),
      ...(authenticodeSignerSha256 ? { authenticodeSignerSha256 } : {}),
      ...(authenticodeSignerIdentity ? { authenticodeSignerIdentity } : {}),
      ...(macosSigningIdentitySha1 ? { macosSigningIdentitySha1: macosSigningIdentitySha1.toLowerCase() } : {}),
    },
    entrypoint: filesDocument.entrypoint,
    toolchain: filesDocument.toolchain,
    build: filesDocument.build,
    totalUncompressedBytes: filesDocument.totalUncompressedBytes,
    fileCount: filesDocument.fileCount,
    files: filesDocument.files,
  };

  assertDaemonRuntimeManifestShape(manifest, archivePath);
  return { manifest, filesDocument };
}

export function assertDaemonRuntimeManifestShape(value, context = 'manifest') {
  const fail = (reason) => {
    throw new Error(`invalid daemon-runtime manifest ${context}: ${reason}`);
  };
  if (!isRecord(value)) fail('root must be an object');
  if (value.schemaVersion !== DAEMON_RUNTIME_MANIFEST_SCHEMA_VERSION) fail('unsupported schemaVersion');

  const { artifact, entrypoint, toolchain, build, files } = value;
  if (!isRecord(artifact)) fail('artifact must be an object');
  if (typeof artifact.fileName !== 'string' || basename(artifact.fileName) !== artifact.fileName || !artifact.fileName) {
    fail('artifact.fileName must be a basename');
  }
  if (!ARCHIVE_FORMATS.has(artifact.format)) fail('artifact.format is unsupported');
  const target = parseDaemonRuntimeTarget(artifact.os, artifact.arch);
  if (artifact.format !== target.archiveFormat) fail('artifact.format mismatches artifact.os');
  if (!Number.isSafeInteger(artifact.size) || artifact.size <= 0) fail('artifact.size must be positive');
  if (typeof artifact.sha256 !== 'string' || !SHA256_RE.test(artifact.sha256)) {
    fail('artifact.sha256 must be lowercase SHA-256 hex');
  }
  if (artifact.authenticodeSignerSha256 !== undefined
    && (typeof artifact.authenticodeSignerSha256 !== 'string' || !SHA256_RE.test(artifact.authenticodeSignerSha256))) {
    fail('artifact.authenticodeSignerSha256 is invalid');
  }
  if (artifact.authenticodeSignerIdentity !== undefined
    && artifact.authenticodeSignerIdentity !== AZURE_ARTIFACT_SIGNING_PUBLISHER_ID) {
    fail('artifact.authenticodeSignerIdentity is invalid');
  }
  if (artifact.macosSigningIdentitySha1 !== undefined
    && (typeof artifact.macosSigningIdentitySha1 !== 'string' || !/^[a-f0-9]{40}$/.test(artifact.macosSigningIdentitySha1))) {
    fail('artifact.macosSigningIdentitySha1 is invalid');
  }

  if (!isRecord(entrypoint) || entrypoint.node !== target.nodeRelativePath || entrypoint.script !== 'package/dist/src/index.js') {
    fail('entrypoint is invalid');
  }
  if (!isRecord(toolchain) || typeof toolchain.nodeVersion !== 'string' || !NODE_VERSION_RE.test(toolchain.nodeVersion)) {
    fail('toolchain.nodeVersion is invalid');
  }
  if (toolchain.nodeProvider === 'official-node') {
    if (typeof toolchain.nodeArchive !== 'string' || basename(toolchain.nodeArchive) !== toolchain.nodeArchive) {
      fail('toolchain.nodeArchive is invalid');
    }
    if (typeof toolchain.nodeArchiveSha256 !== 'string' || !SHA256_RE.test(toolchain.nodeArchiveSha256)) {
      fail('toolchain.nodeArchiveSha256 is invalid');
    }
  } else if (toolchain.nodeProvider === 'local-node-bin') {
    if (typeof toolchain.nodeBinarySha256 !== 'string' || !SHA256_RE.test(toolchain.nodeBinarySha256)) {
      fail('toolchain.nodeBinarySha256 is invalid');
    }
  } else {
    fail('toolchain.nodeProvider is invalid');
  }

  if (!isRecord(build) || typeof build.commit !== 'string' || !/^[a-f0-9]{7,64}$/.test(build.commit)) {
    fail('build.commit is invalid');
  }
  normalizeNodeExeBuildVersion(build.version);

  if (!Number.isSafeInteger(value.totalUncompressedBytes) || value.totalUncompressedBytes <= 0) {
    fail('totalUncompressedBytes must be positive');
  }
  if (!Array.isArray(files) || files.length === 0 || value.fileCount !== files.length) {
    fail('files list must match fileCount');
  }

  const seenPaths = new Set();
  let sumBytes = 0;
  for (const entry of files) {
    if (!isRecord(entry)) fail('file entry must be an object');
    const rel = sanitizeBundleRelativePath(entry.path);
    if (seenPaths.has(rel)) fail(`duplicate file entry: ${rel}`);
    seenPaths.add(rel);
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) fail(`invalid file size for ${rel}`);
    if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) fail(`invalid sha256 for ${rel}`);
    if (typeof entry.executable !== 'boolean') fail(`invalid executable flag for ${rel}`);
    sumBytes += entry.size;
  }
  if (sumBytes !== value.totalUncompressedBytes) {
    fail('totalUncompressedBytes does not match sum of file sizes');
  }
  if (!seenPaths.has(target.nodeRelativePath) || !seenPaths.has('package/dist/src/index.js')) {
    fail('files list missing required runtime entrypoints');
  }
  return value;
}

/**
 * Verify every file in an already-extracted `bundleRoot` against expected manifest entries.
 */
export async function verifyExtractedDaemonRuntime(bundleRoot, expectedFiles, options = {}) {
  const checkExecutableBit = options.checkExecutableBit ?? process.platform !== 'win32';
  const expectedMap = new Map();
  for (const entry of expectedFiles) {
    const safePath = sanitizeBundleRelativePath(entry.path);
    if (expectedMap.has(safePath)) throw new Error(`duplicate manifest file entry: ${safePath}`);
    expectedMap.set(safePath, entry);
  }

  const actualFiles = await collectBundleFileEntries(bundleRoot, {
    ignoreRelativePaths: [DAEMON_RUNTIME_FILES_FILENAME],
  });
  const actualMap = new Map(actualFiles.map((entry) => [entry.path, entry]));

  for (const [relPath, expected] of expectedMap) {
    const actual = actualMap.get(relPath);
    if (!actual) throw new Error(`extracted daemon-runtime missing file: ${relPath}`);
    if (actual.size !== expected.size) {
      throw new Error(`extracted daemon-runtime size mismatch for ${relPath}: expected ${expected.size}, got ${actual.size}`);
    }
    if (actual.sha256 !== expected.sha256) {
      throw new Error(`extracted daemon-runtime checksum mismatch for ${relPath}`);
    }
    if (checkExecutableBit && expected.executable && !actual.executable) {
      throw new Error(`extracted daemon-runtime file lost executable bit: ${relPath}`);
    }
  }
  for (const relPath of actualMap.keys()) {
    if (!expectedMap.has(relPath)) {
      throw new Error(`extracted daemon-runtime contains unexpected untracked file: ${relPath}`);
    }
  }
  return { fileCount: actualFiles.length };
}

function quoteWindowsCmdToken(token) {
  if (typeof token !== 'string') {
    throw new Error(`command token must be a string, got ${typeof token}`);
  }
  if (/[\0\r\n]/u.test(token)) {
    throw new Error('command token contains forbidden control characters');
  }
  if (token.includes('"')) {
    throw new Error('command token cannot contain double quotes for cmd.exe');
  }
  if (token.length === 0) return '""';
  if (!/[\s&|<>^()%!]/u.test(token)) return token;
  return `"${token}"`;
}

/**
 * Resolve a command/args invocation so `.cmd`/`.bat` scripts (including `npm`/`npx`)
 * run via `cmd.exe /d /s /c` on Windows without CVE-2024-27980 `EINVAL` or Node `DEP0190`.
 */
export function resolvePlatformCommand(command, args = [], options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const argList = Array.isArray(args) ? [...args] : [];
  if (platform !== 'win32') {
    return {
      command,
      args: argList,
      options: {},
    };
  }
  const normalized = command === 'npm'
    ? 'npm.cmd'
    : command === 'npx'
      ? 'npx.cmd'
      : command;
  if (!/\.(cmd|bat)$/iu.test(normalized)) {
    return {
      command: normalized,
      args: argList,
      options: {},
    };
  }
  const comspec = env.ComSpec?.trim() || env.COMSPEC?.trim() || 'cmd.exe';
  const cmdLine = [normalized, ...argList].map(quoteWindowsCmdToken).join(' ');
  return {
    command: comspec,
    args: ['/d', '/s', '/c', `"${cmdLine}"`],
    options: { windowsVerbatimArguments: true },
  };
}

/**
 * Resolve the Windows PowerShell 5.1 executable path from `SystemRoot`.
 */
export function resolveWindowsPowerShellPath(env = process.env) {
  const systemRoot = env.SystemRoot?.trim() || 'C:\\Windows';
  return win32Path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function resolveArchivePathForPlatform(targetPath, platform) {
  if (platform === 'win32' && (process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(targetPath) || targetPath.startsWith('\\\\'))) {
    return win32Path.resolve(targetPath);
  }
  return resolve(targetPath);
}

/**
 * Build `-File` arguments for `scripts/windows-zip-archive.ps1`.
 * Passes named script parameters directly so paths with spaces, quotes, or `$`
 * reach PowerShell verbatim without inline command string reparsing.
 */
export function buildWindowsZipPowerShellArgs(mode, sourcePath, destinationPath, options = {}) {
  if (mode !== 'Expand' && mode !== 'Compress') {
    throw new Error(`unsupported Windows zip mode: ${mode}`);
  }
  const platform = options.platform ?? process.platform;
  const scriptPath = options.scriptPath ?? WINDOWS_ZIP_SCRIPT_PATH;
  return [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    scriptPath,
    '-Mode',
    mode,
    '-SourcePath',
    resolveArchivePathForPlatform(sourcePath, platform),
    '-DestinationPath',
    resolveArchivePathForPlatform(destinationPath, platform),
  ];
}

/**
 * Extract a `.tar.gz` or `.zip` archive into `destDir`.
 */
export function extractArchiveToDir(archivePath, format, destDir, options = {}) {
  const platform = options.platform ?? process.platform;
  const run = options.execFileSyncImpl ?? execFileSync;
  const env = options.env ?? process.env;
  const stdio = options.stdio ?? 'pipe';
  const maxBuffer = options.maxBuffer ?? ARCHIVE_COMMAND_MAX_BUFFER;
  if (format === 'tar.gz') {
    run('tar', ['-xzf', archivePath, '-C', destDir], { stdio, maxBuffer });
    return;
  }
  if (format === 'zip') {
    if (platform === 'win32') {
      const psExe = resolveWindowsPowerShellPath(env);
      const args = buildWindowsZipPowerShellArgs('Expand', archivePath, destDir, {
        platform,
        scriptPath: options.scriptPath,
      });
      run(psExe, args, { stdio, maxBuffer });
    } else {
      run('unzip', ['-q', archivePath, '-d', destDir], { stdio, maxBuffer });
    }
    return;
  }
  throw new Error(`unsupported archive format: ${format}`);
}

/**
 * Create a `.tar.gz` or `.zip` archive from `stageDir`.
 */
export function createArchiveFromDir(stageDir, archivePath, format, options = {}) {
  const platform = options.platform ?? process.platform;
  const run = options.execFileSyncImpl ?? execFileSync;
  const env = options.env ?? process.env;
  const stdio = options.stdio ?? 'pipe';
  const maxBuffer = options.maxBuffer ?? ARCHIVE_COMMAND_MAX_BUFFER;
  if (format === 'tar.gz') {
    const entries = options.topEntries ?? readdirSync(stageDir).sort();
    run('tar', ['-czf', archivePath, '-C', stageDir, ...entries], {
      stdio,
      maxBuffer,
      env: { ...env, COPYFILE_DISABLE: '1' },
    });
    return;
  }
  if (format === 'zip') {
    if (platform === 'win32') {
      const psExe = resolveWindowsPowerShellPath(env);
      const args = buildWindowsZipPowerShellArgs('Compress', stageDir, archivePath, {
        platform,
        scriptPath: options.scriptPath,
      });
      run(psExe, args, { stdio, maxBuffer });
    } else {
      const entries = options.topEntries ?? readdirSync(stageDir).sort();
      run('zip', ['-q', '-r', archivePath, ...entries], { cwd: stageDir, stdio, maxBuffer });
    }
    return;
  }
  throw new Error(`unsupported archive format: ${format}`);
}

/**
 * Verify a `.manifest.json` (shape, official Node provenance, optional expected version/commit/os/arch)
 * and, unless `options.manifestOnly` is true, verify the packaged archive against it.
 */
export async function verifyDaemonRuntimeArchive(manifestPath, options = {}) {
  const absManifestPath = resolve(manifestPath);
  const manifestStat = await lstat(absManifestPath);
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink() || manifestStat.size <= 0 || manifestStat.size > DAEMON_RUNTIME_MANIFEST_MAX_BYTES) {
    throw new Error(
      `daemon-runtime manifest ${absManifestPath} size invalid (${manifestStat.size} bytes; must be 1..${DAEMON_RUNTIME_MANIFEST_MAX_BYTES} bytes)`,
    );
  }
  const manifest = assertDaemonRuntimeManifestShape(
    JSON.parse(await readFile(absManifestPath, 'utf8')),
    absManifestPath,
  );
  if (options.requireOfficialNode !== false && manifest.toolchain.nodeProvider !== 'official-node') {
    throw new Error(`daemon-runtime manifest ${absManifestPath} uses non-official nodeProvider (${manifest.toolchain.nodeProvider})`);
  }
  if (options.expectedVersion && manifest.build.version !== normalizeNodeExeBuildVersion(options.expectedVersion)) {
    throw new Error(`daemon-runtime version mismatch: expected ${options.expectedVersion}, got ${manifest.build.version}`);
  }
  if (options.expectedCommit) {
    const normalizedCommit = String(options.expectedCommit).trim().toLowerCase();
    if (!/^[a-f0-9]{7,64}$/.test(normalizedCommit)) {
      throw new Error(`invalid expected daemon-runtime commit: ${options.expectedCommit}`);
    }
    if (manifest.build.commit !== normalizedCommit) {
      throw new Error(`daemon-runtime commit mismatch: expected ${normalizedCommit}, got ${manifest.build.commit}`);
    }
  }
  if (options.expectedOs && manifest.artifact.os !== options.expectedOs) {
    throw new Error(`daemon-runtime os mismatch: expected ${options.expectedOs}, got ${manifest.artifact.os}`);
  }
  if (options.expectedArch && manifest.artifact.arch !== options.expectedArch) {
    throw new Error(`daemon-runtime arch mismatch: expected ${options.expectedArch}, got ${manifest.artifact.arch}`);
  }
  const parsedTarget = parseDaemonRuntimeTarget(manifest.artifact.os, manifest.artifact.arch);
  const npmPaths = resolveTargetNpmToolchainPaths(parsedTarget);
  const manifestFileMap = new Map(manifest.files.map((entry) => [entry.path, entry]));
  const hasAnyNpmArtifact = npmPaths.requiredEntries.some((rel) => manifestFileMap.has(rel));
  if (options.requireNpmToolchain === true || hasAnyNpmArtifact) {
    for (const required of npmPaths.requiredEntries) {
      if (!manifestFileMap.has(required)) {
        throw new Error(`daemon-runtime manifest missing required npm toolchain entry: ${required}`);
      }
    }
    if (manifest.artifact.os !== 'win32') {
      for (const wrapper of [npmPaths.npmWrapperRelativePath, npmPaths.npxWrapperRelativePath]) {
        if (!manifestFileMap.get(wrapper)?.executable) {
          throw new Error(`daemon-runtime manifest npm wrapper missing executable flag: ${wrapper}`);
        }
      }
    }
  }
  const opencodeManifestEntry = manifestFileMap.get(parsedTarget.opencodeRelativePath);
  if (options.requireOpencode === true && !opencodeManifestEntry) {
    throw new Error(`daemon-runtime manifest missing required opencode binary: ${parsedTarget.opencodeRelativePath}`);
  }
  if (opencodeManifestEntry) {
    if (opencodeManifestEntry.size <= 0) {
      throw new Error(`daemon-runtime manifest opencode binary is empty: ${parsedTarget.opencodeRelativePath}`);
    }
    if (manifest.artifact.os !== 'win32' && !opencodeManifestEntry.executable) {
      throw new Error(`daemon-runtime manifest opencode binary missing executable flag: ${parsedTarget.opencodeRelativePath}`);
    }
  }
  if (options.manifestOnly) {
    return manifest;
  }

  const artifactDir = options.artifactDir ? resolve(options.artifactDir) : dirname(absManifestPath);
  const archivePath = join(artifactDir, manifest.artifact.fileName);
  const archiveStat = await stat(archivePath);
  if (!archiveStat.isFile()) throw new Error(`daemon-runtime archive missing: ${archivePath}`);
  if (archiveStat.size !== manifest.artifact.size) {
    throw new Error(`daemon-runtime archive size mismatch: expected ${manifest.artifact.size}, got ${archiveStat.size}`);
  }
  const actualArchiveSha256 = await sha256File(archivePath);
  if (actualArchiveSha256 !== manifest.artifact.sha256) {
    throw new Error(`daemon-runtime archive checksum mismatch: expected ${manifest.artifact.sha256}, got ${actualArchiveSha256}`);
  }

  if (options.verifyContents !== false) {
    const extractDir = mkdtempSync(join(tmpdir(), 'imcodes-daemon-runtime-verify-'));
    try {
      extractArchiveToDir(archivePath, manifest.artifact.format, extractDir);
      await verifyExtractedDaemonRuntime(extractDir, manifest.files, {
        checkExecutableBit: manifest.artifact.os !== 'win32' && process.platform !== 'win32',
      });
    } finally {
      removeDirForceSync(extractDir);
    }
  }
  return manifest;
}

/**
 * Verify a standalone daemon-runtime `.manifest.json` without requiring the
 * `.tar.gz`/`.zip` archive on disk (used when reusing a slim image bundle).
 */
export async function verifyDaemonRuntimeManifest(manifestPath, options = {}) {
  return verifyDaemonRuntimeArchive(manifestPath, { ...options, manifestOnly: true });
}

export async function writeDaemonRuntimeJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value)}\n`, { mode: 0o644 });
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== 'verify') {
    throw new Error('usage: daemon-runtime-artifacts.mjs verify <manifestPath> [--expected-version <v>] [--expected-commit <sha>] [--os <os>] [--arch <arch>] [--allow-local-node] [--archive-only] [--manifest-only]');
  }
  const positional = [];
  const flags = {
    requireOfficialNode: true,
    verifyContents: true,
    manifestOnly: false,
  };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--expected-version') {
      if (i + 1 >= rest.length) throw new Error('missing value for --expected-version');
      flags.expectedVersion = rest[++i];
    } else if (arg === '--expected-commit') {
      if (i + 1 >= rest.length) throw new Error('missing value for --expected-commit');
      flags.expectedCommit = rest[++i];
    } else if (arg === '--os') {
      if (i + 1 >= rest.length) throw new Error('missing value for --os');
      flags.expectedOs = rest[++i];
    } else if (arg === '--arch') {
      if (i + 1 >= rest.length) throw new Error('missing value for --arch');
      flags.expectedArch = rest[++i];
    } else if (arg === '--allow-local-node') flags.requireOfficialNode = false;
    else if (arg === '--archive-only') flags.verifyContents = false;
    else if (arg === '--manifest-only') flags.manifestOnly = true;
    else if (arg.startsWith('--')) throw new Error(`unknown option: ${arg}`);
    else positional.push(arg);
  }
  if (positional.length !== 1) {
    throw new Error('usage: daemon-runtime-artifacts.mjs verify <manifestPath> [...]');
  }
  return { manifestPath: positional[0], flags };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  Promise.resolve().then(async () => {
    const { manifestPath, flags } = parseCliArgs(process.argv.slice(2));
    const manifest = await verifyDaemonRuntimeArchive(manifestPath, flags);
    if (flags.manifestOnly) {
      console.log(
        `verified manifest ${manifest.artifact.fileName} (${manifest.artifact.os}-${manifest.artifact.arch}, ${manifest.fileCount} files, expected archive ${(manifest.artifact.size / 1048576).toFixed(1)} MB compressed, ${(manifest.totalUncompressedBytes / 1048576).toFixed(1)} MB uncompressed)`,
      );
    } else {
      console.log(
        `verified ${manifest.artifact.fileName} (${manifest.artifact.os}-${manifest.artifact.arch}, ${manifest.fileCount} files, ${(manifest.artifact.size / 1048576).toFixed(1)} MB compressed, ${(manifest.totalUncompressedBytes / 1048576).toFixed(1)} MB uncompressed)`,
      );
    }
  }).catch((err) => {
    console.error(`daemon-runtime verification failed: ${err?.message ?? err}`);
    process.exit(1);
  });
}

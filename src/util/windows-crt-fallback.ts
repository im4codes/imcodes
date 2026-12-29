import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { WINDOWS_CRT_DLL_FILENAMES, WINDOWS_CRT_SUBDIR } from '../../shared/windows-crt-dlls.js';
import { getWindowsEnvValue } from '../agent/transport-paths.js';
import { imcodesStateDir } from './imcodes-state-dir.js';

const BUNDLE_FILES_MARKER = 'daemon-runtime.files.json';
const PRIMARY_CRT_DLL = WINDOWS_CRT_DLL_FILENAMES[0];
const ALLOWED_CRT_DLLS_LOWER = new Set<string>(
  WINDOWS_CRT_DLL_FILENAMES.map((name) => name.toLowerCase()),
);

export interface WindowsCrtFallbackOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  nodeExecPath?: string;
  systemRoot?: string;
  bundledRuntimeDir?: string;
  pcAppResourcesDir?: string;
  stateDir?: string;
}

function pathModuleFor(samplePath: string, platform: NodeJS.Platform): typeof path.win32 | typeof path.posix {
  return platform === 'win32' && /^[A-Za-z]:[\\/]/.test(samplePath) ? path.win32 : path.posix;
}

function inspectNonSymlinkRegularFile(filePath: string): { ok: boolean; size: number } {
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0) {
      return { ok: false, size: 0 };
    }
    return { ok: true, size: lst.size };
  } catch {
    return { ok: false, size: 0 };
  }
}

function isNonSymlinkDirectory(dirPath: string): boolean {
  try {
    const lst = lstatSync(dirPath);
    return !lst.isSymbolicLink() && lst.isDirectory();
  } catch {
    return false;
  }
}

function resolveSystem32Dir(env: NodeJS.ProcessEnv, systemRootOverride?: string): string {
  const rawRoot = systemRootOverride?.trim()
    || getWindowsEnvValue(env, 'SystemRoot')?.trim()
    || getWindowsEnvValue(env, 'WINDIR')?.trim()
    || 'C:\\Windows';
  const pathMod = pathModuleFor(rawRoot, 'win32');
  return pathMod.join(rawRoot, 'System32');
}

function resolveBundledRuntimeDirFromNode(opts: WindowsCrtFallbackOptions, env: NodeJS.ProcessEnv): string {
  if (opts.bundledRuntimeDir?.trim()) {
    return opts.bundledRuntimeDir.trim();
  }
  const nodeExec = opts.nodeExecPath?.trim()
    || getWindowsEnvValue(env, 'IMCODES_NODE_BIN')?.trim()
    || process.execPath;
  if (!nodeExec) return '';
  const pathMod = pathModuleFor(nodeExec, 'win32');
  const candidate = pathMod.dirname(nodeExec);
  if (!candidate) return '';
  try {
    if (
      existsSync(pathMod.join(candidate, BUNDLE_FILES_MARKER))
      || (
        existsSync(pathMod.join(candidate, 'package', 'package.json'))
        && existsSync(pathMod.join(candidate, 'package', 'dist', 'src', 'index.js'))
      )
    ) {
      return candidate;
    }
  } catch {
    // ignore unreadable paths
  }
  return '';
}

/**
 * Verify that `dirPath` is a non-symlink directory containing at least the
 * primary CRT DLL and ONLY case-insensitively allowlisted, non-empty,
 * non-symlink regular CRT DLL files (no extra executables, DLLs, subdirs, or links).
 * Stops immediately on the first disallowed entry and never deletes unknown files.
 */
function isIsolatedCrtDirectory(
  dirPath: string,
  pathMod: typeof path.win32 | typeof path.posix,
): boolean {
  if (!isNonSymlinkDirectory(dirPath)) return false;
  let entries: string[];
  try {
    entries = readdirSync(dirPath);
  } catch {
    return false;
  }
  let hasPrimary = false;
  for (const entry of entries) {
    const lower = entry.toLowerCase();
    if (!ALLOWED_CRT_DLLS_LOWER.has(lower)) {
      return false;
    }
    if (!inspectNonSymlinkRegularFile(pathMod.join(dirPath, entry)).ok) {
      return false;
    }
    if (lower === PRIMARY_CRT_DLL.toLowerCase()) {
      hasPrimary = true;
    }
  }
  return hasPrimary;
}

function hasOnlyAllowlistedEntriesIfExists(dirPath: string): boolean {
  let exists = false;
  try {
    lstatSync(dirPath);
    exists = true;
  } catch {
    return true;
  }
  if (!exists) return true;
  if (!isNonSymlinkDirectory(dirPath)) return false;
  try {
    for (const entry of readdirSync(dirPath)) {
      if (!ALLOWED_CRT_DLLS_LOWER.has(entry.toLowerCase())) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function materializeAllowlistedCrtDir(
  sourceDir: string,
  targetDir: string,
  sourcePathMod: typeof path.win32 | typeof path.posix,
  targetPathMod: typeof path.win32 | typeof path.posix,
): string {
  if (!isNonSymlinkDirectory(sourceDir)) return '';
  const primarySrc = sourcePathMod.join(sourceDir, PRIMARY_CRT_DLL);
  if (!inspectNonSymlinkRegularFile(primarySrc).ok) return '';
  // Never modify or mount a target directory already contaminated with unknown entries.
  if (!hasOnlyAllowlistedEntriesIfExists(targetDir)) return '';

  try {
    mkdirSync(targetDir, { recursive: true });
    if (!isNonSymlinkDirectory(targetDir)) return '';

    const stagingDir = targetPathMod.dirname(targetDir);
    for (const dllName of WINDOWS_CRT_DLL_FILENAMES) {
      const srcPath = sourcePathMod.join(sourceDir, dllName);
      const srcInfo = inspectNonSymlinkRegularFile(srcPath);
      if (!srcInfo.ok) continue;
      const destPath = targetPathMod.join(targetDir, dllName);
      const destInfo = inspectNonSymlinkRegularFile(destPath);
      if (destInfo.ok && destInfo.size === srcInfo.size) {
        continue;
      }
      // Stage temp files in the parent directory (same volume, outside PATH-mounted vc-crt/)
      // so a crash between copyFileSync and renameSync never poisons vc-crt/'s strict allowlist.
      const tmpPath = targetPathMod.join(
        stagingDir,
        `.${WINDOWS_CRT_SUBDIR}.${dllName}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`,
      );
      try {
        copyFileSync(srcPath, tmpPath);
        renameSync(tmpPath, destPath);
      } catch {
        try {
          rmSync(tmpPath, { force: true });
        } catch {
          // ignore cleanup failure
        }
      }
    }
    return isIsolatedCrtDirectory(targetDir, targetPathMod) ? targetDir : '';
  } catch {
    // Read-only / unwritable state dir must never break daemon startup.
    return '';
  }
}

/**
 * Returns `true` when Windows `System32` already contains non-empty regular
 * files for all 4 MSVC 2015–2022 CRT redistributable DLLs.
 * Always returns `true` on non-Windows platforms.
 */
export function isSystemWindowsCrtComplete(opts: WindowsCrtFallbackOptions = {}): boolean {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') return true;
  const env = opts.env ?? process.env;
  const system32Dir = resolveSystem32Dir(env, opts.systemRoot);
  const pathMod = pathModuleFor(system32Dir, platform);
  for (const dllName of WINDOWS_CRT_DLL_FILENAMES) {
    if (!inspectNonSymlinkRegularFile(pathMod.join(system32Dir, dllName)).ok) {
      return false;
    }
  }
  return true;
}

/**
 * Resolve an isolated `vc-crt` directory containing ONLY Microsoft VC++ CRT
 * DLLs to append to the END of `PATH` on Windows hosts missing any of the 4
 * required DLLs in `System32`.
 *
 * Never writes to `System32` and never returns PC App `resources/` itself.
 */
export function resolveWindowsCrtFallbackDir(opts: WindowsCrtFallbackOptions = {}): string {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') return '';
  const env = opts.env ?? process.env;
  if (isSystemWindowsCrtComplete({ platform, env, systemRoot: opts.systemRoot })) {
    return '';
  }

  const runtimeDir = resolveBundledRuntimeDirFromNode(opts, env);
  if (runtimeDir) {
    const rtPathMod = pathModuleFor(runtimeDir, platform);
    const bundledCrtDir = rtPathMod.join(runtimeDir, WINDOWS_CRT_SUBDIR);
    if (isIsolatedCrtDirectory(bundledCrtDir, rtPathMod)) {
      return bundledCrtDir;
    }
  }

  const stateDir = opts.stateDir?.trim() || imcodesStateDir(env);
  const statePathMod = pathModuleFor(stateDir, platform);
  const isolatedTargetDir = statePathMod.join(stateDir, WINDOWS_CRT_SUBDIR);

  const explicitResourcesDir = opts.pcAppResourcesDir?.trim();
  const siblingResourcesDir = explicitResourcesDir
    || (
      runtimeDir && pathModuleFor(runtimeDir, platform).basename(runtimeDir).toLowerCase() === 'daemon-runtime'
        ? pathModuleFor(runtimeDir, platform).dirname(runtimeDir)
        : ''
    );

  if (siblingResourcesDir) {
    const resPathMod = pathModuleFor(siblingResourcesDir, platform);
    const materialized = materializeAllowlistedCrtDir(
      siblingResourcesDir,
      isolatedTargetDir,
      resPathMod,
      statePathMod,
    );
    if (materialized) return materialized;
  }

  if (isIsolatedCrtDirectory(isolatedTargetDir, statePathMod)) {
    return isolatedTargetDir;
  }

  return '';
}

function normalizeWinPathEntry(entry: string): string {
  return entry.trim().replace(/[\\/]+$/, '').toLowerCase();
}

/**
 * Remove every case-insensitive / trailing-slash equivalent occurrence of
 * `fallbackDir` from `entries` and append `fallbackDir` once strictly at the END.
 */
export function appendWindowsCrtFallbackLast(
  entries: readonly string[],
  fallbackDir: string,
): string[] {
  const trimmedFallback = fallbackDir.trim();
  if (!trimmedFallback) return [...entries];
  const fallbackNorm = normalizeWinPathEntry(trimmedFallback);
  const next: string[] = [];
  for (const entry of entries) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (normalizeWinPathEntry(trimmed) === fallbackNorm) continue;
    next.push(trimmed);
  }
  next.push(trimmedFallback);
  return next;
}

/**
 * Append the isolated `vc-crt` directory to the END of `PATH`/`Path` on Windows
 * when `System32` is missing any of the 4 MSVC CRT DLLs. Preserves a single
 * canonical `PATH`/`Path` key with case-insensitive deduplication.
 */
export function augmentEnvWithWindowsCrtFallback(
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts: WindowsCrtFallbackOptions = {},
): Record<string, string> {
  const platform = opts.platform ?? process.platform;
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v === 'string') result[k] = v;
  }
  if (platform !== 'win32') return result;

  const fallbackDir = resolveWindowsCrtFallbackDir({ ...opts, platform, env: result });
  if (!fallbackDir) return result;

  const pathKeys = Object.keys(result).filter((k) => k.toUpperCase() === 'PATH');
  const canonicalKey = pathKeys.length === 1 ? pathKeys[0]! : 'PATH';
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const key of pathKeys) {
    for (const part of result[key]!.split(';')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const norm = normalizeWinPathEntry(trimmed);
      if (seen.has(norm)) continue;
      seen.add(norm);
      entries.push(trimmed);
    }
    if (key !== canonicalKey) {
      delete result[key];
    }
  }
  result[canonicalKey] = appendWindowsCrtFallbackLast(entries, fallbackDir).join(';');
  return result;
}

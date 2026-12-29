import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { WINDOWS_CRT_DLL_FILENAMES, WINDOWS_CRT_SUBDIR } from '../../shared/windows-crt-dlls.js';
import { getWindowsEnvValue } from '../agent/transport-paths.js';
import { imcodesStateDir } from './imcodes-state-dir.js';

const BUNDLE_FILES_MARKER = 'daemon-runtime.files.json';
const PRIMARY_CRT_DLL = WINDOWS_CRT_DLL_FILENAMES[0];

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

function materializeAllowlistedCrtDir(sourceDir: string, targetDir: string, pathMod: typeof path.win32 | typeof path.posix): string {
  if (!isNonSymlinkDirectory(sourceDir)) return '';
  const primarySrc = pathMod.join(sourceDir, PRIMARY_CRT_DLL);
  if (!inspectNonSymlinkRegularFile(primarySrc).ok) return '';

  try {
    mkdirSync(targetDir, { recursive: true });
    if (!isNonSymlinkDirectory(targetDir)) return '';

    let copiedPrimary = false;
    for (const dllName of WINDOWS_CRT_DLL_FILENAMES) {
      const srcPath = pathMod.join(sourceDir, dllName);
      const srcInfo = inspectNonSymlinkRegularFile(srcPath);
      if (!srcInfo.ok) continue;
      const destPath = pathMod.join(targetDir, dllName);
      const destInfo = inspectNonSymlinkRegularFile(destPath);
      if (destInfo.ok && destInfo.size === srcInfo.size) {
        if (dllName === PRIMARY_CRT_DLL) copiedPrimary = true;
        continue;
      }
      const tmpPath = pathMod.join(targetDir, `.${dllName}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
      try {
        copyFileSync(srcPath, tmpPath);
        renameSync(tmpPath, destPath);
        if (dllName === PRIMARY_CRT_DLL) copiedPrimary = true;
      } catch {
        try {
          rmSync(tmpPath, { force: true });
        } catch {
          // ignore cleanup failure
        }
      }
    }
    return copiedPrimary || inspectNonSymlinkRegularFile(pathMod.join(targetDir, PRIMARY_CRT_DLL)).ok
      ? targetDir
      : '';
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
    if (
      isNonSymlinkDirectory(bundledCrtDir)
      && inspectNonSymlinkRegularFile(rtPathMod.join(bundledCrtDir, PRIMARY_CRT_DLL)).ok
    ) {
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
    const materialized = materializeAllowlistedCrtDir(siblingResourcesDir, isolatedTargetDir, resPathMod);
    if (materialized) return materialized;
  }

  if (
    isNonSymlinkDirectory(isolatedTargetDir)
    && inspectNonSymlinkRegularFile(statePathMod.join(isolatedTargetDir, PRIMARY_CRT_DLL)).ok
  ) {
    return isolatedTargetDir;
  }

  return '';
}

function normalizeWinPathEntry(entry: string): string {
  return entry.trim().replace(/[\\/]+$/, '').toLowerCase();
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
  const fallbackNorm = normalizeWinPathEntry(fallbackDir);
  if (!seen.has(fallbackNorm)) {
    entries.push(fallbackDir);
  }
  result[canonicalKey] = entries.join(';');
  return result;
}

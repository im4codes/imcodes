#!/usr/bin/env node
/**
 * Transparent `codesign` retry wrapper for electron-builder / `@electron/osx-sign`.
 *
 * Prepended to `PATH` only while `electronBuilderBuildFn` executes on `darwin`.
 * Delegates to `runCodesignWithTimestampRetry('/usr/bin/codesign', ...)` so
 * transient Apple Timestamp Authority errors retry with bounded backoff while
 * preserving exact exit codes and failing fast on permanent, ad-hoc, and `--verify` calls.
 */

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { appendCodesignKeychainArgs, runCodesignWithTimestampRetry } from './macos-release-signing.mjs';

export const DEFAULT_MACOS_CODESIGN_BIN = '/usr/bin/codesign';
export const MACOS_CODESIGN_SHIM_WRAPPER_MARKER = '# IMCODES_CODESIGN_RETRY_SHIM_WRAPPER';

const SHIM_FILE_PATH = fileURLToPath(import.meta.url);

function resolveRealPath(targetPath) {
  const resolved = resolve(targetPath);
  const realpathFn = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;
  try {
    return realpathFn(resolved);
  } catch {
    try {
      return join(realpathFn(dirname(resolved)), basename(resolved));
    } catch {
      return resolved;
    }
  }
}

function readFileIdentity(targetPath) {
  try {
    const stats = statSync(targetPath);
    return {
      dev: stats.dev,
      ino: stats.ino,
      isFile: stats.isFile(),
      size: stats.size,
    };
  } catch {
    return null;
  }
}

function sameFileIdentity(a, b) {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
}

function isWrapperScriptFile(targetPath, identity) {
  if (!identity?.isFile || identity.size <= 0 || identity.size > 4096) return false;
  try {
    return readFileSync(targetPath, 'utf8').includes(MACOS_CODESIGN_SHIM_WRAPPER_MARKER);
  } catch {
    return false;
  }
}

/**
 * Resolve the real `codesign` executable path while rejecting any value that
 * could recurse back into the PATH shim (bare `codesign`, non-absolute paths,
 * symlink/directory aliases such as `/var` vs `/private/var`, or matching file inodes).
 */
export function resolveCodesignToolPath(env = process.env, shimPath = SHIM_FILE_PATH) {
  const configured = typeof env?.IMCODES_CODESIGN_BIN === 'string' ? env.IMCODES_CODESIGN_BIN.trim() : '';
  const candidate = configured || DEFAULT_MACOS_CODESIGN_BIN;
  if (!candidate || candidate === 'codesign' || !isAbsolute(candidate)) {
    throw new Error(`Refusing non-absolute codesign binary path to prevent shim recursion: ${candidate}`);
  }
  const resolvedCandidate = resolveRealPath(candidate);
  const resolvedShimFile = resolveRealPath(shimPath);
  const candidateId = readFileIdentity(candidate);
  const shimFileId = readFileIdentity(shimPath);

  if (resolvedCandidate === resolvedShimFile || sameFileIdentity(candidateId, shimFileId)) {
    throw new Error(`Refusing recursive codesign shim invocation: ${resolvedCandidate}`);
  }

  const shimDir = typeof env?.IMCODES_CODESIGN_SHIM_DIR === 'string' ? env.IMCODES_CODESIGN_SHIM_DIR.trim() : '';
  if (shimDir) {
    const resolvedShimDir = resolveRealPath(shimDir);
    const candidateParentReal = resolveRealPath(dirname(candidate));
    const shimWrapperPath = join(shimDir, 'codesign');
    const resolvedShimWrapper = resolveRealPath(shimWrapperPath);
    const shimWrapperId = readFileIdentity(shimWrapperPath);

    if (
      dirname(resolvedCandidate) === resolvedShimDir
      || candidateParentReal === resolvedShimDir
      || resolvedCandidate === resolvedShimWrapper
      || sameFileIdentity(candidateId, shimWrapperId)
    ) {
      throw new Error(`Refusing recursive codesign shim directory binary: ${resolvedCandidate}`);
    }
  }

  if (isWrapperScriptFile(resolvedCandidate, candidateId)) {
    throw new Error(`Refusing recursive codesign shim wrapper binary: ${resolvedCandidate}`);
  }

  return resolvedCandidate;
}

/**
 * Execute `codesign` (or an explicit `IMCODES_CODESIGN_BIN` override) with TSA retry semantics.
 */
export function runMacosCodesignRetryShim(
  argv = process.argv.slice(2),
  env = process.env,
  deps = {},
) {
  const tool = deps.codesignBin ?? resolveCodesignToolPath(env, deps.shimPath);
  const runWithRetry = deps.runCodesignWithTimestampRetryFn ?? runCodesignWithTimestampRetry;
  const keychainPath = env?.IMCODES_MACOS_KEYCHAIN_PATH ?? '';
  const args = appendCodesignKeychainArgs(argv, keychainPath);
  const retryDeps = { keychainPath };
  if (deps.run) retryDeps.run = deps.run;
  if (deps.sleep) retryDeps.sleep = deps.sleep;
  if (deps.retryDelaysSeconds) retryDeps.retryDelaysSeconds = deps.retryDelaysSeconds;
  if (deps.attempts !== undefined) retryDeps.attempts = deps.attempts;
  return runWithRetry(tool, args, {}, retryDeps);
}

if (process.argv[1] && resolveRealPath(process.argv[1]) === resolveRealPath(SHIM_FILE_PATH)) {
  try {
    runMacosCodesignRetryShim(process.argv.slice(2), process.env);
  } catch (error) {
    const hasChildOutput =
      error && typeof error === 'object' && (error.stderr !== undefined || error.stdout !== undefined);
    if (!hasChildOutput) {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${msg}\n`);
    }
    const status = error && typeof error === 'object' ? error.status : undefined;
    process.exit(typeof status === 'number' && Number.isInteger(status) && status > 0 ? status : 1);
  }
}

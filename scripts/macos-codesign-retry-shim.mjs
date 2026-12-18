#!/usr/bin/env node
/**
 * Transparent `codesign` retry wrapper for electron-builder / `@electron/osx-sign`.
 *
 * Prepended to `PATH` only while `electronBuilderBuildFn` executes on `darwin`.
 * Delegates to `runCodesignWithTimestampRetry('/usr/bin/codesign', ...)` so
 * transient Apple Timestamp Authority errors retry with bounded backoff while
 * preserving exact exit codes and failing fast on permanent, ad-hoc, and `--verify` calls.
 */

import { dirname, isAbsolute, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { runCodesignWithTimestampRetry } from './macos-release-signing.mjs';

export const DEFAULT_MACOS_CODESIGN_BIN = '/usr/bin/codesign';

const SHIM_FILE_PATH = fileURLToPath(import.meta.url);

/**
 * Resolve the real `codesign` executable path while rejecting any value that
 * could recurse back into the PATH shim (bare `codesign` or a path inside the shim dir).
 */
export function resolveCodesignToolPath(env = process.env, shimPath = SHIM_FILE_PATH) {
  const configured = typeof env?.IMCODES_CODESIGN_BIN === 'string' ? env.IMCODES_CODESIGN_BIN.trim() : '';
  const candidate = configured || DEFAULT_MACOS_CODESIGN_BIN;
  if (!candidate || candidate === 'codesign' || !isAbsolute(candidate)) {
    throw new Error(`Refusing non-absolute codesign binary path to prevent shim recursion: ${candidate}`);
  }
  const resolvedCandidate = resolve(candidate);
  if (resolvedCandidate === resolve(shimPath)) {
    throw new Error(`Refusing recursive codesign shim invocation: ${resolvedCandidate}`);
  }
  const shimDir = typeof env?.IMCODES_CODESIGN_SHIM_DIR === 'string' ? env.IMCODES_CODESIGN_SHIM_DIR.trim() : '';
  if (shimDir && dirname(resolvedCandidate) === resolve(shimDir)) {
    throw new Error(`Refusing recursive codesign shim directory binary: ${resolvedCandidate}`);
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
  const retryDeps = {};
  if (deps.run) retryDeps.run = deps.run;
  if (deps.sleep) retryDeps.sleep = deps.sleep;
  if (deps.retryDelaysSeconds) retryDeps.retryDelaysSeconds = deps.retryDelaysSeconds;
  if (deps.attempts !== undefined) retryDeps.attempts = deps.attempts;
  return runWithRetry(tool, argv, {}, retryDeps);
}

if (process.argv[1] && resolve(process.argv[1]) === SHIM_FILE_PATH) {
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

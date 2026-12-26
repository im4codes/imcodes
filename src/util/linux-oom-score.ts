import { createHash } from 'node:crypto';
import {
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  type SpawnOptions,
  type SpawnOptionsWithoutStdio,
} from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { imcodesStateDir } from './imcodes-state-dir.js';

/**
 * Canonical Linux OOM priority hierarchy (higher = killed first under global_oom):
 * - host services: ~0
 * - daemon (`imcodes.service`): ~200 (inherited from user@.service / app.slice)
 * - PTY interactive shells (`crates/imcodes-edge/src/terminal.rs`): 400
 * - transport agent children & their tool grandchildren (Chromium/FFmpeg/Remotion/Vitest/Cargo): 700
 * - `exec_remote` commands (`crates/imcodes-edge/src/exec.rs`): 800
 *
 * Unprivileged Linux processes can always raise `/proc/<pid>/oom_score_adj`
 * monotonically (up to 1000) without root / CAP_SYS_RESOURCE, and must never
 * attempt to lower it below the current value.
 */
export const LINUX_PTY_SHELL_OOM_SCORE_ADJ = 400;
export const LINUX_AGENT_CHILD_OOM_SCORE_ADJ = 700;
export const LINUX_EXEC_CHILD_OOM_SCORE_ADJ = 800;

export type LinuxOomScoreAdjustResult =
  | { ok: true; changed: boolean; score: number }
  | {
    ok: false;
    reason: 'unsupported_platform' | 'invalid_pid' | 'invalid_score' | 'exited' | 'unparseable' | 'fs_error';
    code?: string;
  };

export interface LinuxOomScoreDeps {
  platform?: NodeJS.Platform;
  readFileSync?: (path: string, encoding: 'utf8') => string;
  writeFileSync?: (path: string, data: string, encoding: 'utf8') => void;
}

export interface LinuxOomWrapOptions {
  platform?: NodeJS.Platform;
  targetScore?: number;
  procPath?: string;
  cwd?: string | URL;
  env?: NodeJS.ProcessEnv;
}

export interface LinuxOomWrapperExecutableOptions extends LinuxOomWrapOptions {
  wrapperDir?: string;
  nodeExecPath?: string;
}

const PROC_OOM_SCORE_RE = /^-?\d+$/u;
const DEFAULT_PROC_OOM_PATH = '/proc/self/oom_score_adj';
const DEFAULT_UNIX_PATH = '/usr/bin:/bin';
const NODE_SCRIPT_EXT_RE = /\.(?:js|mjs|tsx?|jsx)$/u;

function resolveCwdString(cwd?: string | URL): string {
  if (typeof cwd === 'string' && cwd.length > 0) return cwd;
  if (cwd instanceof URL) return fileURLToPath(cwd);
  return process.cwd();
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a POSIX executable against the child's `cwd` and `env.PATH` (NOT daemon cwd).
 * Returns the resolved absolute path when runnable, or `null` when missing/non-executable
 * so callers can fall back to native `spawn()` and preserve `ENOENT`/`EACCES`.
 */
function resolveRunnableLinuxExecutable(
  command: string,
  cwd?: string | URL,
  env?: NodeJS.ProcessEnv,
): string | null {
  if (!command) return null;
  const baseCwd = resolveCwdString(cwd);
  if (command.includes('/')) {
    const resolved = isAbsolute(command) ? command : resolve(baseCwd, command);
    return isExecutableFile(resolved) ? resolved : null;
  }
  // Match Node.js / libuv Unix PATH lookup (POSIX execvp) strictly:
  // - `env === undefined`: inherit daemon `process.env.PATH` (or `/usr/bin:/bin` if unset)
  // - `env !== undefined` with missing/undefined `PATH`: default to `/usr/bin:/bin` (never daemon PATH)
  // - `PATH === ''`: single empty segment resolves against child `cwd`
  const rawPathValue = env === undefined
    ? process.env.PATH
    : (Object.prototype.hasOwnProperty.call(env, 'PATH') ? env.PATH : undefined);
  const pathValue = rawPathValue === undefined ? DEFAULT_UNIX_PATH : rawPathValue;
  for (const segment of pathValue.split(':')) {
    const dir = segment === '' ? baseCwd : (isAbsolute(segment) ? segment : resolve(baseCwd, segment));
    const candidate = join(dir, command);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function isValidTargetScore(targetScore: number): boolean {
  return typeof targetScore === 'number' && Number.isInteger(targetScore) && targetScore >= 0 && targetScore <= 1000;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

function childHasExited(child: Pick<ChildProcess, 'exitCode' | 'signalCode'>): boolean {
  return (child.exitCode !== null && child.exitCode !== undefined)
    || (child.signalCode !== null && child.signalCode !== undefined);
}

/**
 * Pure POSIX `sh` snippet (no external `cat` fork needed) that monotonically raises
 * `procPath` to at least `targetScore` before `exec`, strictly fail-open.
 */
function buildLinuxOomAdjustBody(targetExpr: string, procPath: string = DEFAULT_PROC_OOM_PATH): string {
  const quotedPath = shellSingleQuote(procPath);
  return `p=${quotedPath}; `
    + 'if [ -r "$p" ] && [ -w "$p" ]; then '
    + 'IFS= read -r cur < "$p" 2>/dev/null || true; '
    + 'case "$cur" in ""|*[!0-9-]*) ;; -|?*-*) ;; '
    + `*) if [ "$cur" -ge -1000 ] && [ "$cur" -le 1000 ] && [ "$cur" -lt ${targetExpr} ] 2>/dev/null; then `
    + `printf '%s\\n' ${targetExpr} > "$p" 2>/dev/null || true; fi ;; `
    + 'esac; fi';
}

export function buildLinuxOomWrapperScript(procPath: string = DEFAULT_PROC_OOM_PATH): string {
  return `${buildLinuxOomAdjustBody('"$1"', procPath)}; shift; exec "$@"`;
}

/**
 * Wrap an Agent command on Linux so the child raises its own `/proc/self/oom_score_adj`
 * BEFORE calling `exec "$@"`, guaranteeing that even the very first tool grandchild forked
 * by the Agent inherits the raised OOM score.
 *
 * On non-Linux platforms (or when an explicit path containing `/` does not exist, so
 * Node still emits a native `ENOENT`), returns the original command and args unchanged.
 */
export function wrapLinuxAgentCommand(
  command: string,
  args: readonly string[],
  options?: LinuxOomWrapOptions,
): { command: string; args: string[]; wrapped: boolean } {
  const platform = options?.platform ?? process.platform;
  const targetScore = options?.targetScore ?? LINUX_AGENT_CHILD_OOM_SCORE_ADJ;
  if (platform !== 'linux' || !isValidTargetScore(targetScore)) {
    return { command, args: [...args], wrapped: false };
  }
  // Pre-resolve using the child's cwd and env.PATH so relative paths like `./agent`
  // existing only in `options.cwd` and `env: { PATH: '' }` are protected, while missing
  // bare or explicit commands (including `env: {}` without PATH) stay unwrapped and emit
  // native Node `ENOENT`/`EACCES`. Pass the exact resolved path to `exec` so `/bin/sh`
  // never performs a second PATH lookup that could disagree with Node.
  const resolved = resolveRunnableLinuxExecutable(command, options?.cwd, options?.env);
  if (!resolved) {
    return { command, args: [...args], wrapped: false };
  }
  return {
    command: '/bin/sh',
    args: [
      '-c',
      buildLinuxOomWrapperScript(options?.procPath),
      'imcodes-oom-wrap',
      String(targetScore),
      resolved,
      ...args,
    ],
    wrapped: true,
  };
}

/**
 * Spawn an Agent child with Linux pre-exec OOM score raising (no-op off Linux).
 * Preserves argv, cwd, env, stdio, detached process group, and signal handling because
 * `/bin/sh` replaces itself via `exec "$@"`.
 */
export function spawnWithLinuxOomProtection(
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio,
  spawnFn?: typeof spawn,
  oomOptions?: LinuxOomWrapOptions,
): ChildProcessWithoutNullStreams;
export function spawnWithLinuxOomProtection(
  command: string,
  args: readonly string[],
  options: SpawnOptions,
  spawnFn?: typeof spawn,
  oomOptions?: LinuxOomWrapOptions,
): ChildProcess;
export function spawnWithLinuxOomProtection(
  command: string,
  args: readonly string[],
  options: SpawnOptions,
  spawnFn: typeof spawn = spawn,
  oomOptions?: LinuxOomWrapOptions,
): ChildProcess {
  const wrapped = wrapLinuxAgentCommand(command, args, {
    cwd: options.cwd,
    env: options.env,
    ...oomOptions,
  });
  return spawnFn(wrapped.command, wrapped.args, options);
}

function writeContentAddressedOomFile(
  content: string,
  prefix: string,
  ext: string,
  targetScore: number,
  mode: number,
  wrapperDir?: string,
): string | undefined {
  const digest = createHash('sha256').update(content).digest('hex').slice(0, 16);
  const dir = wrapperDir ?? join(imcodesStateDir(), 'oom-wrappers');
  const filePath = join(dir, `${prefix}-${targetScore}-${digest}${ext}`);
  try {
    try {
      const existing = readFileSync(filePath, 'utf8');
      if (existing === content) return filePath;
    } catch { /* create below */ }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
      chmodSync(tmpPath, mode);
      renameSync(tmpPath, filePath);
    } catch (error) {
      try { unlinkSync(tmpPath); } catch { /* ignore cleanup failure */ }
      throw error;
    }
    return filePath;
  } catch {
    return undefined;
  }
}

/**
 * Materialize and reuse a content-addressed CommonJS `--require` preload script on Linux
 * that raises `/proc/self/oom_score_adj` monotonically and fail-open before the target
 * Node script runs (used by SDK options like Qoder WorkerTransport `executableArgs`).
 * Returns `undefined` off Linux, on invalid targetScore, or on fs errors.
 */
export function ensureLinuxOomPreloadScript(
  options?: Pick<LinuxOomWrapperExecutableOptions, 'platform' | 'targetScore' | 'procPath' | 'wrapperDir'>,
): string | undefined {
  const platform = options?.platform ?? process.platform;
  const targetScore = options?.targetScore ?? LINUX_AGENT_CHILD_OOM_SCORE_ADJ;
  if (platform !== 'linux' || !isValidTargetScore(targetScore)) {
    return undefined;
  }
  const procPath = options?.procPath ?? DEFAULT_PROC_OOM_PATH;
  const script = `'use strict';\n`
    + `try {\n`
    + `  const fs = require('node:fs');\n`
    + `  const p = ${JSON.stringify(procPath)};\n`
    + `  const target = ${targetScore};\n`
    + `  const raw = fs.readFileSync(p, 'utf8').trim();\n`
    + `  if (/^-?\\d+$/.test(raw)) {\n`
    + `    const cur = Number.parseInt(raw, 10);\n`
    + `    if (Number.isSafeInteger(cur) && cur >= -1000 && cur <= 1000 && cur < target) {\n`
    + `      fs.writeFileSync(p, target + '\\n', 'utf8');\n`
    + `    }\n`
    + `  }\n`
    + `} catch {}\n`;
  return writeContentAddressedOomFile(script, 'oom-preload', '.cjs', targetScore, 0o600, options?.wrapperDir);
}

/**
 * For SDKs that accept only a CLI executable path (not a custom `spawnFn`, e.g. Copilot
 * and Qoder's shared daemon), materialize and reuse a content-addressed POSIX `/bin/sh`
 * wrapper on Linux that raises `/proc/self/oom_score_adj` before `exec`ing the target
 * executable (or `node <target>` for JS/TS script entrypoints).
 * Fail-open: returns `targetPath` unchanged off Linux, when missing, or on fs errors.
 */
export function ensureLinuxOomWrapperExecutable(
  targetPath: string,
  options?: LinuxOomWrapperExecutableOptions,
): string {
  const platform = options?.platform ?? process.platform;
  const targetScore = options?.targetScore ?? LINUX_AGENT_CHILD_OOM_SCORE_ADJ;
  if (platform !== 'linux' || !isValidTargetScore(targetScore) || !targetPath.trim()) {
    return targetPath;
  }
  const resolvedTarget = NODE_SCRIPT_EXT_RE.test(targetPath)
    ? (targetPath.includes('/')
      ? (isAbsolute(targetPath) ? targetPath : resolve(resolveCwdString(options?.cwd), targetPath))
      : targetPath)
    : resolveRunnableLinuxExecutable(targetPath, options?.cwd, options?.env);
  if (!resolvedTarget) return targetPath;
  try {
    if (!statSync(resolvedTarget).isFile()) return targetPath;
  } catch {
    return targetPath;
  }
  const nodeExecPath = options?.nodeExecPath ?? process.execPath;
  const execLine = NODE_SCRIPT_EXT_RE.test(resolvedTarget)
    ? `exec ${shellSingleQuote(nodeExecPath)} ${shellSingleQuote(resolvedTarget)} "$@"`
    : `exec ${shellSingleQuote(resolvedTarget)} "$@"`;
  const script = `#!/bin/sh\n${buildLinuxOomAdjustBody(String(targetScore), options?.procPath)}\n${execLine}\n`;
  return writeContentAddressedOomFile(script, 'oom', '.sh', targetScore, 0o700, options?.wrapperDir) ?? targetPath;
}

/**
 * Monotonically raise `/proc/<pid>/oom_score_adj` on Linux to at least `targetScore`.
 * Retained as a fail-open fallback for lifecycle binders and non-wrapped test doubles;
 * real Linux launches must prefer `spawnWithLinuxOomProtection` /
 * `ensureLinuxOomWrapperExecutable` so the adjustment takes effect before `exec`.
 */
export function raiseLinuxChildOomScoreAdj(
  pid: number | undefined | null,
  targetScore: number = LINUX_AGENT_CHILD_OOM_SCORE_ADJ,
  deps?: LinuxOomScoreDeps,
): LinuxOomScoreAdjustResult {
  const platform = deps?.platform ?? process.platform;
  if (platform !== 'linux') {
    return { ok: false, reason: 'unsupported_platform' };
  }
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
    return { ok: false, reason: 'invalid_pid' };
  }
  if (!isValidTargetScore(targetScore)) {
    return { ok: false, reason: 'invalid_score' };
  }

  const procPath = `/proc/${pid}/oom_score_adj`;
  const read = deps?.readFileSync ?? readFileSync;
  const write = deps?.writeFileSync ?? writeFileSync;

  let currentRaw: string;
  try {
    currentRaw = read(procPath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return { ok: false, reason: 'fs_error', ...(code ? { code } : {}) };
  }

  const trimmed = currentRaw.trim();
  if (!PROC_OOM_SCORE_RE.test(trimmed)) {
    return { ok: false, reason: 'unparseable' };
  }
  const current = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(current) || current < -1000 || current > 1000) {
    return { ok: false, reason: 'unparseable' };
  }
  if (current >= targetScore) {
    return { ok: true, changed: false, score: current };
  }

  try {
    write(procPath, `${targetScore}\n`, 'utf8');
    return { ok: true, changed: true, score: targetScore };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return { ok: false, reason: 'fs_error', ...(code ? { code } : {}) };
  }
}

/**
 * Convenience wrapper for `ChildProcess`: skips non-Linux, missing PID, or exited children.
 */
export function raiseLinuxChildOomScoreAdjForChild(
  child: Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode'> | null | undefined,
  targetScore: number = LINUX_AGENT_CHILD_OOM_SCORE_ADJ,
  deps?: LinuxOomScoreDeps,
): LinuxOomScoreAdjustResult {
  const platform = deps?.platform ?? process.platform;
  if (platform !== 'linux') {
    return { ok: false, reason: 'unsupported_platform' };
  }
  if (!child || childHasExited(child)) {
    return { ok: false, reason: 'exited' };
  }
  return raiseLinuxChildOomScoreAdj(child.pid, targetScore, deps);
}

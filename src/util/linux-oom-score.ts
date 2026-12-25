import { readFileSync, writeFileSync } from 'node:fs';
import type { ChildProcess } from 'node:child_process';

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

const PROC_OOM_SCORE_RE = /^-?\d+$/u;

function childHasExited(child: Pick<ChildProcess, 'exitCode' | 'signalCode'>): boolean {
  return (child.exitCode !== null && child.exitCode !== undefined)
    || (child.signalCode !== null && child.signalCode !== undefined);
}

/**
 * Monotonically raise `/proc/<pid>/oom_score_adj` on Linux to at least `targetScore`.
 * Runs synchronously right after `spawn()` so grandchildren forked by the agent child
 * inherit the raised score immediately. Strictly fail-open: never throws on procfs
 * errors, unparseable content, permission limits, or exited PIDs.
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
  if (typeof targetScore !== 'number' || !Number.isInteger(targetScore) || targetScore < 0 || targetScore > 1000) {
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

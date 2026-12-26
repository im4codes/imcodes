import { readFileSync, statSync } from 'node:fs';
import { expect } from 'vitest';
import {
  buildLinuxOomWrapperScript,
  LINUX_AGENT_CHILD_OOM_SCORE_ADJ,
} from '../../src/util/linux-oom-score.js';

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

/**
 * Unwrap and strictly validate a command passed to `spawn()` under
 * `spawnWithLinuxOomProtection`. On Linux, verifies the `/bin/sh` OOM wrapper
 * raises `oom_score_adj` to `targetScore` before `exec`ing the resolved target;
 * on non-Linux platforms, verifies the target executable is spawned directly.
 */
export function unwrapExpectedLinuxOomSpawn(
  command: string,
  args: readonly string[] | undefined,
  targetScore: number = LINUX_AGENT_CHILD_OOM_SCORE_ADJ,
): { executable: string; args: readonly string[] } {
  const actualArgs = args ?? [];
  if (process.platform !== 'linux') {
    return { executable: command, args: actualArgs };
  }
  expect(command).toBe('/bin/sh');
  expect(actualArgs[0]).toBe('-c');
  expect(actualArgs[1]).toBe(buildLinuxOomWrapperScript());
  expect(actualArgs[2]).toBe('imcodes-oom-wrap');
  expect(actualArgs[3]).toBe(String(targetScore));
  expect(typeof actualArgs[4]).toBe('string');
  return {
    executable: actualArgs[4]!,
    args: actualArgs.slice(5),
  };
}

/**
 * Strictly validate an executable path passed to an SDK that only accepts a CLI
 * path (wrapped via `ensureLinuxOomWrapperExecutable` on Linux, direct off Linux).
 */
export function expectExpectedLinuxOomWrapperPath(
  launchPath: string | undefined,
  expectedTarget: string,
  targetScore: number = LINUX_AGENT_CHILD_OOM_SCORE_ADJ,
): void {
  if (process.platform !== 'linux') {
    expect(launchPath).toBe(expectedTarget);
    return;
  }
  expect(typeof launchPath).toBe('string');
  expect(launchPath).not.toBe(expectedTarget);
  expect(launchPath!.endsWith('.sh')).toBe(true);
  expect(launchPath!).toContain('/oom-wrappers/');
  const stat = statSync(launchPath!);
  expect(stat.isFile()).toBe(true);
  expect(stat.mode & 0o111).not.toBe(0);
  const content = readFileSync(launchPath!, 'utf8');
  expect(content.startsWith('#!/bin/sh\n')).toBe(true);
  expect(content).toContain(`printf '%s\\n' ${targetScore} > "$p"`);
  expect(content).toContain(`exec ${shellSingleQuote(expectedTarget)} "$@"`);
}

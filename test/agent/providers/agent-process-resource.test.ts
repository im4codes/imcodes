import { EventEmitter } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const raiseForChildMock = vi.fn();
const registerAgentMock = vi.fn(async () => 'res_1');
const registerSharedMock = vi.fn(async () => ({
  resourceId: 'res_shared_1',
  owner: { sessionName: 'daemon', sessionInstanceId: 'd1', runtimeEpoch: 'e1' },
}));
const releaseMock = vi.fn(async () => {});

vi.mock('../../../src/util/linux-oom-score.js', () => ({
  raiseLinuxChildOomScoreAdjForChild: (...args: unknown[]) => raiseForChildMock(...args),
}));

vi.mock('../../../src/daemon/session-resource-service.js', () => ({
  registerAgentProcessResource: (...args: unknown[]) => registerAgentMock(...args),
  registerSharedProviderAgentResource: (...args: unknown[]) => registerSharedMock(...args),
  releaseSessionResource: (...args: unknown[]) => releaseMock(...args),
}));

import {
  bindAgentProcessResource,
  bindSharedProviderProcessResource,
} from '../../../src/agent/providers/agent-process-resource.js';

function fakeChild(pid = 12345, exitCode: number | null = null): ChildProcess {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    pid,
    exitCode,
    signalCode: null,
  }) as unknown as ChildProcess;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n');
}

describe('agent-process-resource OOM isolation & per-site provider spawn coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('raises OOM score in bindAgentProcessResource even when owner is null', async () => {
    const child = fakeChild(5555);
    const lease = bindAgentProcessResource(null, child);
    expect(raiseForChildMock).toHaveBeenCalledTimes(1);
    expect(raiseForChildMock).toHaveBeenCalledWith(child);
    expect(registerAgentMock).not.toHaveBeenCalled();
    await lease.release();
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it('raises OOM score in bindAgentProcessResource with a valid owner', async () => {
    const child = fakeChild(6666);
    const owner = { sessionName: 'deck_test_brain', sessionInstanceId: 'inst1', runtimeEpoch: 'ep1' };
    const lease = bindAgentProcessResource(owner, child);
    expect(raiseForChildMock).toHaveBeenCalledTimes(1);
    expect(raiseForChildMock).toHaveBeenCalledWith(child);
    expect(registerAgentMock).toHaveBeenCalledWith(owner, 6666);
    await lease.release();
    expect(releaseMock).toHaveBeenCalledWith('res_1', owner);
  });

  it('raises OOM score in bindSharedProviderProcessResource even when providerId is empty', async () => {
    const child = fakeChild(7777);
    const lease = bindSharedProviderProcessResource('', child);
    expect(raiseForChildMock).toHaveBeenCalledTimes(1);
    expect(raiseForChildMock).toHaveBeenCalledWith(child);
    expect(registerSharedMock).not.toHaveBeenCalled();
    await lease.release();
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it('raises OOM score in bindSharedProviderProcessResource with a valid providerId', async () => {
    const child = fakeChild(8888);
    const lease = bindSharedProviderProcessResource('cursor-acp', child);
    expect(raiseForChildMock).toHaveBeenCalledTimes(1);
    expect(raiseForChildMock).toHaveBeenCalledWith(child);
    expect(registerSharedMock).toHaveBeenCalledWith('cursor-acp', 8888);
    await lease.release();
    expect(releaseMock).toHaveBeenCalled();
  });

  it('forbids any bare spawn() call site and verifies every SDK-launched provider uses pre-exec OOM protection', () => {
    const repoRoot = join(import.meta.dirname, '../../..');
    const providersDir = join(repoRoot, 'src/agent/providers');
    const providerFiles = readdirSync(providersDir)
      .filter((name) => name.endsWith('.ts') && name !== 'agent-process-resource.ts')
      .map((name) => join(providersDir, name));
    const filesToCheck = [...providerFiles, join(repoRoot, 'src/agent/codex-runtime-config.ts')];

    let totalProtectedSpawns = 0;
    for (const filePath of filesToCheck) {
      const codeOnly = stripComments(readFileSync(filePath, 'utf8'));
      const bareSpawnMatches = codeOnly.match(/\bspawn\s*\(/gu) ?? [];
      expect(
        bareSpawnMatches,
        `Found unwrapped bare spawn() call(s) in ${filePath}: use spawnWithLinuxOomProtection()`,
      ).toEqual([]);
      totalProtectedSpawns += codeOnly.match(/\bspawnWithLinuxOomProtection\s*\(/gu)?.length ?? 0;
    }
    // 13 direct provider spawn sites + muse-code-sdk spawnFn + 2 codex-runtime-config probes.
    // (qoder-sdk wraps `pathToQoderCLIExecutable` via `ensureLinuxOomWrapperExecutable`, checked below.)
    expect(totalProtectedSpawns).toBeGreaterThanOrEqual(16);

    // Explicitly verify SDK-launched local Agent providers hook into pre-exec OOM protection.
    const museCode = stripComments(readFileSync(join(providersDir, 'muse-code-sdk.ts'), 'utf8'));
    expect(museCode).toMatch(/spawnMspConnection\s*\([\s\S]*?spawnFn\s*:[\s\S]*?spawnWithLinuxOomProtection\s*\(/u);

    const qoderCode = stripComments(readFileSync(join(providersDir, 'qoder-sdk.ts'), 'utf8'));
    expect(qoderCode).not.toMatch(/options\.spawnQoderCLIProcess\s*=/u);
    expect(qoderCode).not.toMatch(/options\.executable\s*=/u);
    expect(qoderCode).toMatch(/options\.pathToQoderCLIExecutable\s*=\s*ensureLinuxOomWrapperExecutable\s*\(/u);
    expect(qoderCode).toMatch(/ensureLinuxOomPreloadScript\s*\([\s\S]*?options\.executableArgs\s*=\s*\[\s*'--require'/u);

    const copilotConfig = stripComments(readFileSync(join(repoRoot, 'src/agent/copilot-runtime-config.ts'), 'utf8'));
    expect(copilotConfig).toMatch(/function buildCopilotClientOptions[\s\S]*?ensureLinuxOomWrapperExecutable\s*\(/u);
    expect(copilotConfig).not.toMatch(/function buildCopilotClientOptions[\s\S]*?process\.env\[COPILOT_CLI_PATH_ENV\]/u);
  });

  it('keeps Rust edge PTY shell (400) strictly below agent workloads (700) and exec_remote (800)', () => {
    const repoRoot = join(import.meta.dirname, '../../..');
    const terminalRs = readFileSync(join(repoRoot, 'crates/imcodes-edge/src/terminal.rs'), 'utf8');
    const execRs = readFileSync(join(repoRoot, 'crates/imcodes-edge/src/exec.rs'), 'utf8');
    expect(terminalRs).toMatch(/\/proc\/self\/oom_score_adj\\0";\s*const VAL: &\[u8\] = b"400";/u);
    expect(execRs).toMatch(/\/proc\/self\/oom_score_adj\\0";\s*const VAL: &\[u8\] = b"800";/u);
  });
});

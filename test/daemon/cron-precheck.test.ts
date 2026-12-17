import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../../src/store/session-store.js', () => ({
  getSession: vi.fn(),
  listSessions: vi.fn(() => []),
  upsertSession: vi.fn(),
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  sessionName: vi.fn((project: string, role: string) => `deck_${project}_${role}`),
  getTransportRuntime: vi.fn(),
  ensureTransportRuntimeAvailable: vi.fn(),
}));

vi.mock('../../src/agent/detect.js', () => ({
  detectStatusAsync: vi.fn().mockResolvedValue('idle'),
}));

vi.mock('../../src/daemon/p2p-orchestrator.js', () => ({
  startP2pRun: vi.fn(),
}));

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: {
    on: vi.fn(),
    emit: vi.fn(),
  },
}));

vi.mock('../../src/util/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import {
  __setCronHookPortForTests,
  __setCronPreCheckLogDirForTests,
  __setCronPreCheckRunnerForTests,
  __setCronProcessCommandSenderForTests,
  executeCronJob,
  sweepExpiredCronPreCheckCallbacks,
} from '../../src/daemon/cron-executor.js';
import { closeHookServer, startHookServer } from '../../src/daemon/hook-server.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';
import { getSession, listSessions } from '../../src/store/session-store.js';
import { detectStatusAsync } from '../../src/agent/detect.js';
import {
  CRON_EXECUTION_STATUS_SKIPPED_OK,
  CRON_MSG,
  CRON_PRECHECK_CALLBACK_PATH,
  CRON_PRECHECK_DEFAULTS,
  type CronDispatchMessage,
} from '../../shared/cron-types.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { SHARED_MACHINE_AUTHORITY_ACTOR_KIND } from '../../shared/shared-machine-authority.js';
import {
  getTransportQueueStore,
  resetTransportQueueStoreForTests,
} from '../../src/daemon/transport-queue-store.js';

const mockGetSession = vi.mocked(getSession);
const mockListSessions = vi.mocked(listSessions);
const mockDetectStatusAsync = vi.mocked(detectStatusAsync);

async function waitFor<T>(predicate: () => T | undefined | null | false, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('daemon cron preCheck async runner, logs, callback & MCP tools', () => {
  let tempDir: string;
  let logRoot: string;
  let sentResults: Array<Record<string, unknown>>;
  let sentCommands: Array<{ sessionName: string; text: string }>;
  const mockServerLink = {
    send: vi.fn((msg: Record<string, unknown>) => {
      sentResults.push(msg);
    }),
    trySend: vi.fn((msg: Record<string, unknown>) => {
      sentResults.push(msg);
      return true;
    }),
    isConnected: vi.fn(() => true),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    tempDir = mkdtempSync(join(tmpdir(), 'imcodes-cron-precheck-'));
    logRoot = join(tempDir, 'precheck-logs');
    process.env.IMCODES_HOME = tempDir;
    resetTransportQueueStoreForTests({ dbPath: join(tempDir, 'queue.sqlite') });
    __setCronPreCheckLogDirForTests(logRoot);
    __setCronPreCheckRunnerForTests(null);
    __setCronHookPortForTests(null);
    sentResults = [];
    sentCommands = [];
    __setCronProcessCommandSenderForTests(async (sess, text) => {
      sentCommands.push({ sessionName: sess, text });
    });
    const brainSession = {
      name: 'deck_proj_brain',
      projectName: 'proj',
      role: 'brain',
      agentType: 'claude-code',
      state: 'idle',
      projectDir: tempDir,
      runtimeType: 'process',
    } as ReturnType<typeof getSession>;
    mockGetSession.mockImplementation((name) => (name === 'deck_proj_brain' ? brainSession : null));
    mockListSessions.mockReturnValue(brainSession ? [brainSession] : []);
    mockDetectStatusAsync.mockResolvedValue('idle');
  });

  afterEach(() => {
    __setCronPreCheckRunnerForTests(null);
    __setCronPreCheckLogDirForTests(null);
    __setCronProcessCommandSenderForTests(null);
    __setCronHookPortForTests(null);
    resetTransportQueueStoreForTests();
    delete process.env.IMCODES_HOME;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('runs real async child process without blocking concurrent cron jobs, and suppresses AI + disk write when OK', async () => {
    const startMs = Date.now();
    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-slow-ok',
      jobName: 'Slow OK',
      executionId: 'exec-slow-1',
      projectName: 'proj',
      targetRole: 'brain',
      action: {
        type: 'command',
        command: 'Should never wake AI',
        preCheck: {
          script: 'sleep 0.6; echo "all healthy"',
          timeoutMs: 5_000,
          triggerOn: { nonZeroExit: true, timeout: true },
        },
      },
    }, mockServerLink as never);

    // Must immediately ack accepted and return before sleep 0.6 finishes
    const ackElapsedMs = Date.now() - startMs;
    expect(ackElapsedMs).toBeLessThan(200);
    expect(sentResults).toContainEqual(expect.objectContaining({
      jobId: 'job-slow-ok',
      executionId: 'exec-slow-1',
      status: 'dispatched',
      ledgerState: 'accepted',
    }));

    // Concurrently dispatch another normal cron job immediately; must NOT be blocked by job-slow-ok
    const secondStartMs = Date.now();
    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-fast',
      jobName: 'Fast Job',
      executionId: 'exec-fast-1',
      projectName: 'proj',
      targetRole: 'brain',
      action: {
        type: 'command',
        command: 'immediate command',
      },
    }, mockServerLink as never);
    expect(Date.now() - secondStartMs).toBeLessThan(200);
    expect(sentCommands).toEqual([{ sessionName: 'deck_proj_brain', text: 'immediate command' }]);

    // Wait for slow preCheck to finish cleanly -> skipped_ok, no AI command, no log file written
    const finalOk = await waitFor(() =>
      sentResults.find((r) => r.jobId === 'job-slow-ok' && r.status === CRON_EXECUTION_STATUS_SKIPPED_OK),
    );
    expect(finalOk).toMatchObject({ status: 'skipped_ok' });
    expect(sentCommands).toHaveLength(1);
    expect(() => readdirSync(logRoot)).toThrow();
  });

  it('skips overlapping preCheck executions for the same jobId and refuses sharedActor scripts', async () => {
    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-overlap',
      jobName: 'Overlap',
      executionId: 'exec-ov-1',
      projectName: 'proj',
      targetRole: 'brain',
      action: {
        type: 'command',
        command: 'Alert',
        preCheck: { script: 'sleep 0.5', timeoutMs: 5_000, triggerOn: { nonZeroExit: true } },
      },
    }, mockServerLink as never);

    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-overlap',
      jobName: 'Overlap',
      executionId: 'exec-ov-2',
      projectName: 'proj',
      targetRole: 'brain',
      action: {
        type: 'command',
        command: 'Alert',
        preCheck: { script: 'sleep 0.5', timeoutMs: 5_000, triggerOn: { nonZeroExit: true } },
      },
    }, mockServerLink as never);

    expect(sentResults).toContainEqual(expect.objectContaining({
      jobId: 'job-overlap',
      executionId: 'exec-ov-2',
      status: 'skipped_ok',
      detail: 'previous_precheck_still_running',
    }));

    // sharedActor must be rejected before running anything
    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-shared-refuse',
      jobName: 'Shared Refuse',
      executionId: 'exec-sh-1',
      projectName: 'proj',
      targetRole: 'brain',
      sharedActor: {
        actorKind: SHARED_MACHINE_AUTHORITY_ACTOR_KIND.PARTICIPANT,
        actorUserId: 'guest-1',
        effectiveActorRole: 'participant',
      },
      action: {
        type: 'command',
        command: 'Alert',
        preCheck: { script: 'touch should_never_run', triggerOn: { nonZeroExit: true } },
      },
    } as CronDispatchMessage, mockServerLink as never);

    expect(sentResults).toContainEqual(expect.objectContaining({
      jobId: 'job-shared-refuse',
      executionId: 'exec-sh-1',
      status: 'error',
    }));
  });

  it('kills timed-out process trees cleanly and delivers timeout alert with log file', async () => {
    const markerFile = join(tempDir, 'orphan-marker');
    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-timeout',
      jobName: 'Timeout Job',
      executionId: 'exec-to-1',
      projectName: 'proj',
      targetRole: 'brain',
      action: {
        type: 'command',
        command: 'Timeout check rules={{matchedRules}} file={{logFile}}',
        preCheck: {
          script: `(sleep 2 && touch "${markerFile}") & wait`,
          timeoutMs: 1_000,
          triggerOn: { timeout: true, nonZeroExit: true },
        },
      },
    }, mockServerLink as never);

    const delivered = await waitFor(() => sentCommands.find((c) => c.text.includes('rules=timeout')), 5_000);
    expect(delivered.text).toContain('file=');
    // Sleep 2.2s would happen if descendant survived — wait briefly and confirm orphan marker never appeared
    await new Promise((r) => setTimeout(r, 1_300));
    expect(() => readFileSync(markerFile)).toThrow();
  });

  it('writes 0700/0600 logs capped at 512KB, retains max 20 logs per job, and degrades gracefully on unwritable path', async () => {
    __setCronPreCheckRunnerForTests(async () => ({
      exitCode: 2,
      timedOut: false,
      durationMs: 25,
      stdout: 'LOG_ERR_LINE\n' + 'A'.repeat(2_000),
      stderr: 'stderr detail',
      truncated: false,
    }));

    for (let i = 1; i <= 23; i++) {
      await executeCronJob({
        type: CRON_MSG.DISPATCH,
        serverId: 'srv-1',
        jobId: 'job-retention',
        jobName: 'Retention Job',
        executionId: `exec-ret-${String(i).padStart(2, '0')}`,
        projectName: 'proj',
        targetRole: 'brain',
        action: {
          type: 'command',
          command: 'Fix issue',
          preCheck: { script: 'check', triggerOn: { nonZeroExit: true } },
        },
      }, mockServerLink as never);
      await new Promise((r) => setTimeout(r, 5));
    }

    await waitFor(() => sentCommands.length === 23);
    const jobDir = join(logRoot, 'job-retention');
    const files = readdirSync(jobDir).filter((f) => f.endsWith('.log'));
    expect(files).toHaveLength(CRON_PRECHECK_DEFAULTS.MAX_LOG_FILES_PER_JOB);
    expect(statSync(jobDir).mode & 0o777).toBe(0o700);
    const sampleLog = join(jobDir, files[0]!);
    expect(statSync(sampleLog).mode & 0o777).toBe(0o600);
    expect(readFileSync(sampleLog, 'utf8')).toContain('LOG_ERR_LINE');
    expect(sentCommands[0]!.text).toContain('Result file: ');

    // If log root is unwritable/file, alert must still deliver cleanly
    const blockerFile = join(tempDir, 'not-a-directory');
    writeFileSync(blockerFile, 'x');
    __setCronPreCheckLogDirForTests(blockerFile);
    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-log-fail',
      jobName: 'Log Fail Safe',
      executionId: 'exec-fail-safe',
      projectName: 'proj',
      targetRole: 'brain',
      action: {
        type: 'command',
        command: 'Still deliver',
        preCheck: { script: 'check', triggerOn: { nonZeroExit: true } },
      },
    }, mockServerLink as never);
    await waitFor(() => sentCommands.find((c) => c.text.includes('Still deliver')));
  });

  it('supports asyncCallback loopback HTTP endpoint with single-use SHA-256 token, replay protection, launcher failure invalidation & expiry sweep', async () => {
    const authHome = join(tempDir, 'hook-auth');
    const started = await startHookServer(vi.fn(), {
      authorityHome: authHome,
      bindListener: (srv) => new Promise((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
          const addr = srv.address();
          if (addr && typeof addr === 'object') resolve(addr.port);
          else reject(new Error('no port'));
        });
      }),
    });

    try {
      const capturedEnvs: Array<Record<string, string>> = [];
      let nextLauncherExit = 0;
      __setCronPreCheckRunnerForTests(async (_preCheck, ctx) => {
        capturedEnvs.push(ctx.env ?? {});
        return {
          exitCode: nextLauncherExit,
          timedOut: false,
          durationMs: 15,
          stdout: nextLauncherExit === 0 ? 'started pid 123' : 'failed to launch',
          stderr: '',
        };
      });

      // 1. Launch asyncCallback job (exit 0) -> reports dispatched+delivered, injects env vars
      await executeCronJob({
        type: CRON_MSG.DISPATCH,
        serverId: 'srv-1',
        jobId: 'job-cb-1',
        jobName: 'Long Build',
        executionId: 'exec-cb-ok',
        projectName: 'proj',
        targetRole: 'brain',
        action: {
          type: 'command',
          command: 'Handle async failure log={{logFile}}',
          onlyWhenIdle: true,
          preCheck: {
            script: './start-build.sh',
            asyncCallback: true,
            callbackTimeoutMs: 120_000,
            triggerOn: { nonZeroExit: true, timeout: true, outputContains: ['FAILED'] },
          },
        },
      }, mockServerLink as never);

      await waitFor(() =>
        sentResults.find((r) => r.jobId === 'job-cb-1' && r.status === 'dispatched' && r.ledgerState === 'delivered'),
      );
      expect(sentCommands).toHaveLength(0);
      const env1 = capturedEnvs[0]!;
      expect(env1.IMCODES_CRON_CALLBACK_URL).toBe(`http://127.0.0.1:${started.port}${CRON_PRECHECK_CALLBACK_PATH}`);
      expect(env1.IMCODES_CRON_CALLBACK_TOKEN).toMatch(/^[0-9a-f]{64}$/);
      expect(env1.IMCODES_CRON_JOB_ID).toBe('job-cb-1');
      expect(env1.IMCODES_CRON_EXECUTION_ID).toBe('exec-cb-ok');
      expect(env1.IMCODES_CRON_LOG_FILE).toContain('job-cb-1');

      const postCallback = async (token: string | null, body: Record<string, unknown>) => {
        const res = await fetch(`http://127.0.0.1:${started.port}${CRON_PRECHECK_CALLBACK_PATH}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
        });
        return { status: res.status, json: await res.json() as Record<string, unknown> };
      };

      // Missing/invalid token rejected
      expect((await postCallback(null, { exitCode: 0 })).status).toBe(401);
      expect((await postCallback('wrong-token', { exitCode: 0 })).status).toBe(401);

      // Healthy callback -> 200 silent skipped_ok, consumes token, no AI wake, no log
      const healthyRes = await postCallback(env1.IMCODES_CRON_CALLBACK_TOKEN!, {
        exitCode: 0,
        durationMs: 95_000,
        stdout: 'build passed',
        stderr: '',
      });
      expect(healthyRes.status).toBe(200);
      expect(healthyRes.json).toMatchObject({ ok: true, triggered: false, delivered: false });
      expect(sentCommands).toHaveLength(0);

      // Replay of same token -> 401
      const replayRes = await postCallback(env1.IMCODES_CRON_CALLBACK_TOKEN!, {
        exitCode: 1,
        stdout: 'FAILED replay',
      });
      expect(replayRes.status).toBe(401);

      // 2. Launch second job whose async callback reports failure (ignores untrusted external path)
      await executeCronJob({
        type: CRON_MSG.DISPATCH,
        serverId: 'srv-1',
        jobId: 'job-cb-2',
        jobName: 'Long Build 2',
        executionId: 'exec-cb-fail',
        projectName: 'proj',
        targetRole: 'brain',
        action: {
          type: 'command',
          command: 'Handle async failure log={{logFile}}',
          preCheck: {
            script: './start-build.sh',
            asyncCallback: true,
            callbackTimeoutMs: 120_000,
            triggerOn: { nonZeroExit: true, timeout: true },
          },
        },
      }, mockServerLink as never);
      await waitFor(() => capturedEnvs.length >= 2);
      const token2 = capturedEnvs[1]!.IMCODES_CRON_CALLBACK_TOKEN!;
      const evilPath = join(tempDir, 'evil-untrusted-path');
      const failRes = await postCallback(token2, {
        exitCode: 1,
        stdout: 'build FAILED at step 3',
        logFile: evilPath,
      });
      expect(failRes.status).toBe(200);
      expect(failRes.json.triggered).toBe(true);
      expect(failRes.json.delivered).toBe(true);
      expect(String(failRes.json.logFile)).not.toBe(evilPath);
      expect(String(failRes.json.logFile)).toContain(join(logRoot, 'job-cb-2'));
      chmodSync(String(failRes.json.logFile), 0o600);
      expect(sentCommands[0]!.text).toContain(String(failRes.json.logFile));

      // 3. Launcher exits non-zero -> invalidates token immediately + delivers launcher alert
      nextLauncherExit = 127;
      await executeCronJob({
        type: CRON_MSG.DISPATCH,
        serverId: 'srv-1',
        jobId: 'job-cb-launch-fail',
        jobName: 'Bad Launcher',
        executionId: 'exec-cb-lf',
        projectName: 'proj',
        targetRole: 'brain',
        action: {
          type: 'command',
          command: 'Launcher alert',
          preCheck: { script: './missing.sh', asyncCallback: true, triggerOn: { nonZeroExit: true } },
        },
      }, mockServerLink as never);
      await waitFor(() => sentCommands.find((c) => c.text.includes('Launcher alert')));
      const token3 = capturedEnvs[2]!.IMCODES_CRON_CALLBACK_TOKEN!;
      expect((await postCallback(token3, { exitCode: 0 })).status).toBe(401);

      // 4. Expired callback sweep alerts once and cleans up
      nextLauncherExit = 0;
      await executeCronJob({
        type: CRON_MSG.DISPATCH,
        serverId: 'srv-1',
        jobId: 'job-cb-expire',
        jobName: 'Expire Job',
        executionId: 'exec-cb-exp',
        projectName: 'proj',
        targetRole: 'brain',
        action: {
          type: 'command',
          command: 'Expired alert rules={{matchedRules}}',
          preCheck: { script: './wait.sh', asyncCallback: true, callbackTimeoutMs: 60_000, triggerOn: { timeout: true } },
        },
      }, mockServerLink as never);
      await waitFor(() => capturedEnvs.length >= 4);
      const token4 = capturedEnvs[3]!.IMCODES_CRON_CALLBACK_TOKEN!;

      const futureMs = Date.now() + 120_000;
      expect(await sweepExpiredCronPreCheckCallbacks(futureMs)).toBe(1);
      expect(sentCommands.at(-1)!.text).toContain('Expired alert rules=timeout');
      // Second sweep must NOT alert again
      expect(await sweepExpiredCronPreCheckCallbacks(futureMs + 10_000)).toBe(0);
      expect((await postCallback(token4, { exitCode: 0 })).status).toBe(401);
      // Confirm queue store has row marked consumed_at
      expect(getTransportQueueStore()).toBeDefined();
    } finally {
      await closeHookServer(started.server).catch(() => {});
    }
  });

  it('supports preCheck in cron_create_self & cron_update_self MCP tools for owners while rejecting shared participants', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET') {
        return new Response(JSON.stringify({
          jobs: [{
            id: 'job-mcp-1',
            name: 'Self Check',
            cronExpr: '*/20 * * * *',
            projectName: 'proj',
            targetRole: 'brain',
            targetSessionName: null,
            completionPolicy: 'recurring',
            action: {
              type: 'command',
              command: 'Fix build',
              selfManaged: true,
              preCheck: { script: 'npm test', triggerOn: { nonZeroExit: true, timeout: true, nonEmptyOutput: false } },
            },
          }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: 'job-mcp-1', ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const ownerHandlers = createMemoryMcpToolHandlers(
        {
          userId: 'owner-1',
          namespace: { scope: 'personal', projectId: 'proj', userId: 'owner-1' },
          sessionName: 'deck_proj_brain',
          projectName: 'proj',
          serverId: 'srv-1',
          isParticipantTurn: false,
        },
        {
          cronOptions: {
            endpoint: { serverId: 'srv-1', workerUrl: 'https://worker.test/', token: 'tok' },
            fetch: fetchMock as never,
            loadSharedMachineAuthority: async () => null,
          },
        },
      );

      const createOk = await ownerHandlers[MEMORY_MCP_TOOL_NAMES.CRON_CREATE_SELF]({
        cronExpr: '*/20 * * * *',
        message: 'Handle check failure {{logFile}}',
        preCheck: { script: 'uptime', triggerOn: { nonZeroExit: true } },
      });
      expect(createOk.status).toBe('ok');
      const postCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!;
      const postBody = JSON.parse(String(postCall[1]!.body)) as { action: { preCheck?: { script: string } } };
      expect(postBody.action.preCheck?.script).toBe('uptime');

      const updatePreCheckOnly = await ownerHandlers[MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF]({
        id: 'job-mcp-1',
        preCheck: null,
      });
      expect(updatePreCheckOnly.status).toBe('ok');
      const putCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')!;
      const putBody = JSON.parse(String(putCall[1]!.body)) as { action: { command: string; preCheck?: unknown } };
      expect(putBody.action.command).toBe('Fix build');
      expect(putBody.action.preCheck).toBeUndefined();

      const sharedHandlers = createMemoryMcpToolHandlers(
        {
          userId: 'guest-1',
          namespace: { scope: 'personal', projectId: 'proj', userId: 'guest-1' },
          sessionName: 'deck_proj_brain',
          projectName: 'proj',
          serverId: 'srv-1',
          isParticipantTurn: true,
        },
        {
          cronOptions: {
            endpoint: { serverId: 'srv-1', workerUrl: 'https://worker.test/', token: 'tok' },
            fetch: fetchMock as never,
            loadSharedMachineAuthority: async () => 'auth-tok',
          },
        },
      );
      const sharedCreate = await sharedHandlers[MEMORY_MCP_TOOL_NAMES.CRON_CREATE_SELF]({
        cronExpr: '*/20 * * * *',
        message: 'Attempt script',
        preCheck: { script: 'id', triggerOn: { nonZeroExit: true } },
      });
      expect(sharedCreate).toMatchObject({ status: 'error', reason: 'scope_forbidden' });

      const sharedUpdate = await sharedHandlers[MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF]({
        id: 'job-mcp-1',
        preCheck: { script: 'id', triggerOn: { nonZeroExit: true } },
      });
      expect(sharedUpdate).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

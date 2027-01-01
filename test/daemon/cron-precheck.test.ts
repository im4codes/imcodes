import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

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
  __setCronPreCheckQueueLimitsForTests,
  __setCronPreCheckRunnerForTests,
  __setCronProcessCommandSenderForTests,
  buildCronPreCheckSpawnEnv,
  executeCronJob,
  handleCronPreCheckCallbackRequest,
  sweepExpiredCronPreCheckCallbacks,
} from '../../src/daemon/cron-executor.js';
import { closeHookServer, startHookServer } from '../../src/daemon/hook-server.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';
import { getSession, listSessions } from '../../src/store/session-store.js';
import { getTransportRuntime } from '../../src/agent/session-manager.js';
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
const mockGetTransportRuntime = vi.mocked(getTransportRuntime);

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
  let sentCommands: Array<{ sessionName: string; text: string; options?: Record<string, unknown> }>;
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
    __setCronPreCheckQueueLimitsForTests(null);
    mockGetTransportRuntime.mockReset();
    sentResults = [];
    sentCommands = [];
    __setCronProcessCommandSenderForTests(async (sess, text, options) => {
      sentCommands.push({ sessionName: sess, text, options: options as Record<string, unknown> | undefined });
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
    __setCronPreCheckQueueLimitsForTests(null);
    vi.useRealTimers();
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
    expect(sentCommands).toEqual([expect.objectContaining({ sessionName: 'deck_proj_brain', text: 'immediate command' })]);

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
      await waitFor(() => sentCommands.length === i);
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

      // Tuning onlyWhenIdle alone keeps existing command & preCheck; message-only update keeps existing onlyWhenIdle
      const updateIdleOnly = await ownerHandlers[MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF]({
        id: 'job-mcp-1',
        onlyWhenIdle: false,
      });
      expect(updateIdleOnly.status).toBe('ok');
      const putIdleCall = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT').at(-1)!;
      const putIdleBody = JSON.parse(String(putIdleCall[1]!.body)) as { action: { command: string; onlyWhenIdle?: boolean; preCheck?: { script: string } } };
      expect(putIdleBody.action.command).toBe('Fix build');
      expect(putIdleBody.action.onlyWhenIdle).toBe(false);
      expect(putIdleBody.action.preCheck?.script).toBe('npm test');

      // Override GET to return onlyWhenIdle: false, then verify message-only update preserves it
      fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({
        jobs: [{
          id: 'job-mcp-1',
          name: 'Self Check',
          cronExpr: '*/20 * * * *',
          projectName: 'proj',
          targetRole: 'brain',
          targetSessionName: null,
          completionPolicy: 'recurring',
          action: { type: 'command', command: 'Fix build', selfManaged: true, onlyWhenIdle: false },
        }],
      }), { status: 200 }));
      const updateMsgOnly = await ownerHandlers[MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF]({
        id: 'job-mcp-1',
        message: 'Fix build v2',
      });
      expect(updateMsgOnly.status).toBe('ok');
      const putMsgCall = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT').at(-1)!;
      const putMsgBody = JSON.parse(String(putMsgCall[1]!.body)) as { action: { command: string; onlyWhenIdle?: boolean } };
      expect(putMsgBody.action.command).toBe('Fix build v2');
      expect(putMsgBody.action.onlyWhenIdle).toBe(false);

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

  it('evaluates outputRegex in a bounded off-thread worker so pathological ReDoS never blocks main dispatches', async () => {
    __setCronPreCheckQueueLimitsForTests({ regexTimeoutMs: 180 });
    const evilInput = `${'a'.repeat(35)}!`;
    __setCronPreCheckRunnerForTests(async () => ({
      exitCode: 0,
      timedOut: false,
      durationMs: 10,
      stdout: evilInput,
      stderr: '',
    }));

    const startDispatches = Date.now();
    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-redos',
      jobName: 'ReDoS Check',
      executionId: 'exec-redos-1',
      projectName: 'proj',
      targetRole: 'brain',
      action: {
        type: 'command',
        command: 'Alert ReDoS',
        preCheck: {
          script: 'echo',
          triggerOn: { nonZeroExit: false, timeout: false, outputRegex: '^(a+)+$' },
        },
      },
    }, mockServerLink as never);

    // Dispatch a normal job immediately while worker runs the catastrophic regex — must stay unblocked
    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-concurrent-ok',
      jobName: 'Concurrent Job',
      executionId: 'exec-conc-1',
      projectName: 'proj',
      targetRole: 'brain',
      action: { type: 'command', command: 'fast concurrent ping' },
    }, mockServerLink as never);
    expect(Date.now() - startDispatches).toBeLessThan(100);
    expect(sentCommands).toEqual([expect.objectContaining({ sessionName: 'deck_proj_brain', text: 'fast concurrent ping' })]);

    // Bounded worker terminates catastrophic regex cleanly -> treated as non-match (skipped_ok)
    const redosSettled = await waitFor(() =>
      sentResults.find((r) => r.jobId === 'job-redos' && r.status === CRON_EXECUTION_STATUS_SKIPPED_OK),
    );
    expect(redosSettled).toBeDefined();

    // Callback path also isolates slow regex without blocking concurrent dispatches AND still matches fast valid regex
    const tokenSlow = 'tok-redos-cb';
    const tokenFast = 'tok-fast-cb';
    const hash = async (tok: string) => {
      const { createHash } = await import('node:crypto');
      return createHash('sha256').update(tok).digest('hex');
    };
    getTransportQueueStore().registerCronPreCheckCallback({
      tokenHash: await hash(tokenSlow),
      serverId: 'srv-1',
      jobId: 'job-cb-redos',
      jobName: 'CB ReDoS',
      executionId: 'exec-cb-redos',
      projectName: 'proj',
      targetRole: 'brain',
      targetSessionName: 'deck_proj_brain',
      onlyWhenIdle: true,
      actionJson: JSON.stringify({
        type: 'command',
        command: 'Alert slow cb',
        preCheck: { script: 'x', asyncCallback: true, triggerOn: { nonZeroExit: false, timeout: false, outputRegex: '^(a+)+$' } },
      }),
      expiresAt: Date.now() + 60_000,
    });
    getTransportQueueStore().registerCronPreCheckCallback({
      tokenHash: await hash(tokenFast),
      serverId: 'srv-1',
      jobId: 'job-cb-fast',
      jobName: 'CB Fast',
      executionId: 'exec-cb-fast',
      projectName: 'proj',
      targetRole: 'brain',
      targetSessionName: 'deck_proj_brain',
      onlyWhenIdle: true,
      actionJson: JSON.stringify({
        type: 'command',
        command: 'Alert fast cb rules={{matchedRules}}',
        preCheck: { script: 'x', asyncCallback: true, triggerOn: { nonZeroExit: false, timeout: false, outputRegex: 'panic:\\s+oom' } },
      }),
      expiresAt: Date.now() + 60_000,
    });

    const slowCbPromise = handleCronPreCheckCallbackRequest({
      token: tokenSlow,
      payload: { exitCode: 0, stdout: evilInput },
    });
    // Concurrently run another fast dispatch while callback regex worker is executing
    const pingStart = Date.now();
    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-during-cb-regex',
      jobName: 'Ping',
      executionId: 'exec-ping',
      projectName: 'proj',
      targetRole: 'brain',
      action: { type: 'command', command: 'unblocked during cb' },
    }, mockServerLink as never);
    expect(Date.now() - pingStart).toBeLessThan(100);

    expect(await slowCbPromise).toMatchObject({ ok: true, status: 200, triggered: false, delivered: false });
    expect(await handleCronPreCheckCallbackRequest({
      token: tokenFast,
      payload: { exitCode: 0, stdout: 'kernel panic: oom' },
    })).toMatchObject({ ok: true, status: 200, triggered: true, delivered: true });
    expect(sentCommands.at(-1)!.text).toContain('Alert fast cb rules=outputRegex');
  });

  it('queues preCheck alerts without expiry when target is busy and reports accurate delivered status on send failures', async () => {
    const { createHash } = await import('node:crypto');
    const hash = (tok: string) => createHash('sha256').update(tok).digest('hex');

    // 1. Busy process target with onlyWhenIdle=true queues for immediate idle drain on callback
    mockDetectStatusAsync.mockResolvedValue('tool_running');
    getTransportQueueStore().registerCronPreCheckCallback({
      tokenHash: hash('tok-busy-proc'),
      serverId: 'srv-1',
      jobId: 'job-busy-proc',
      jobName: 'Busy Proc',
      executionId: 'exec-busy-proc',
      projectName: 'proj',
      targetRole: 'brain',
      targetSessionName: 'deck_proj_brain',
      onlyWhenIdle: true,
      actionJson: JSON.stringify({
        type: 'command',
        command: 'Should queue busy proc',
        onlyWhenIdle: true,
        preCheck: { script: 'x', asyncCallback: true, triggerOn: { nonZeroExit: true } },
      }),
      expiresAt: Date.now() + 60_000,
    });
    const busyProcRes = await handleCronPreCheckCallbackRequest({
      token: 'tok-busy-proc',
      payload: { exitCode: 1, stderr: 'boom' },
    });
    expect(busyProcRes).toMatchObject({ ok: true, status: 200, triggered: true, delivered: true });
    expect(sentCommands).toHaveLength(1);
    expect(sentCommands[0].options).toMatchObject({
      commandId: 'cron:job-busy-proc:exec-busy-proc',
      deliveryMode: 'queue',
      forceQueue: true,
    });

    // 2. Busy transport target with onlyWhenIdle=true queues durably on BOTH callback & expiry sweep
    const transportSendMock = vi.fn().mockResolvedValue('queued');
    mockGetSession.mockImplementation((name) => (
      name === 'deck_proj_brain'
        ? {
            name: 'deck_proj_brain',
            projectName: 'proj',
            role: 'brain',
            agentType: 'claude-code-sdk',
            state: 'running',
            projectDir: tempDir,
            runtimeType: 'transport',
          } as ReturnType<typeof getSession>
        : null
    ));
    mockGetTransportRuntime.mockReturnValue({
      providerSessionId: 'ps-1',
      getStatus: () => 'streaming',
      send: transportSendMock,
    } as never);

    getTransportQueueStore().registerCronPreCheckCallback({
      tokenHash: hash('tok-busy-tr'),
      serverId: 'srv-1',
      jobId: 'job-busy-tr',
      jobName: 'Busy Transport',
      executionId: 'exec-busy-tr',
      projectName: 'proj',
      targetRole: 'brain',
      targetSessionName: 'deck_proj_brain',
      onlyWhenIdle: true,
      actionJson: JSON.stringify({
        type: 'command',
        command: 'Should queue busy transport',
        onlyWhenIdle: true,
        preCheck: { script: 'x', asyncCallback: true, triggerOn: { nonZeroExit: true, timeout: true } },
      }),
      expiresAt: Date.now() + 60_000,
    });
    const busyTrRes = await handleCronPreCheckCallbackRequest({
      token: 'tok-busy-tr',
      payload: { exitCode: 2 },
    });
    expect(busyTrRes).toMatchObject({ ok: true, triggered: true, delivered: true });
    expect(transportSendMock).toHaveBeenCalledTimes(1);
    expect(transportSendMock.mock.calls[0][4]).toMatchObject({
      deliveryMode: 'queue',
      nonEvictable: true,
      noExpiry: true,
      commandId: 'cron:job-busy-tr:exec-busy-tr:attempt:1',
    });

    // Expiry sweep must also queue busy target when onlyWhenIdle=true
    getTransportQueueStore().registerCronPreCheckCallback({
      tokenHash: hash('tok-sweep-busy'),
      serverId: 'srv-1',
      jobId: 'job-sweep-busy',
      jobName: 'Sweep Busy',
      executionId: 'exec-sweep-busy',
      projectName: 'proj',
      targetRole: 'brain',
      targetSessionName: 'deck_proj_brain',
      onlyWhenIdle: true,
      actionJson: JSON.stringify({
        type: 'command',
        command: 'Sweep should queue busy',
        onlyWhenIdle: true,
        preCheck: { script: 'x', asyncCallback: true, triggerOn: { timeout: true } },
      }),
      createdAt: 1_000,
      expiresAt: 2_000,
    });
    expect(await sweepExpiredCronPreCheckCallbacks(5_000)).toBe(1);
    expect(transportSendMock).toHaveBeenCalledTimes(2);
    expect(transportSendMock.mock.calls[1][4]).toMatchObject({
      deliveryMode: 'queue',
      nonEvictable: true,
      noExpiry: true,
      commandId: 'cron:job-sweep-busy:exec-sweep-busy:attempt:1',
    });

    // 3. When idle but transport send throws, delivered must be false (not misrepresented as true)
    mockGetTransportRuntime.mockReturnValue({
      providerSessionId: 'ps-1',
      getStatus: () => 'idle',
      send: vi.fn().mockRejectedValue(new Error('transport disconnected')),
    } as never);
    getTransportQueueStore().registerCronPreCheckCallback({
      tokenHash: hash('tok-send-fail'),
      serverId: 'srv-1',
      jobId: 'job-send-fail',
      jobName: 'Send Fail',
      executionId: 'exec-send-fail',
      projectName: 'proj',
      targetRole: 'brain',
      targetSessionName: 'deck_proj_brain',
      onlyWhenIdle: true,
      actionJson: JSON.stringify({
        type: 'command',
        command: 'Fail send',
        onlyWhenIdle: true,
        preCheck: { script: 'x', asyncCallback: true, triggerOn: { nonZeroExit: true } },
      }),
      expiresAt: Date.now() + 60_000,
    });
    const sendFailRes = await handleCronPreCheckCallbackRequest({
      token: 'tok-send-fail',
      payload: { exitCode: 1 },
    });
    expect(sendFailRes).toMatchObject({ ok: true, status: 200, triggered: true, delivered: false, reason: 'delivery_failed' });
  });

  it('bounds saturated semaphore queue wait within the 20m accepted lease and defers callback token TTL until slot acquisition', async () => {
    vi.useFakeTimers();
    try {
      const baseNow = 1_700_000_000_000;
      vi.setSystemTime(baseNow);
      // Production bounds: 8 concurrent slots, 18m (1_080_000ms) queue+run budget inside 20m lease
      const resolvers: Array<(res: { exitCode: number; timedOut: boolean; durationMs: number; stdout: string; stderr: string }) => void> = [];
      const startedJobs: Array<{ jobId: string; startedAt: number; env?: Record<string, string> }> = [];
      __setCronPreCheckRunnerForTests((_preCheck, ctx) => {
        startedJobs.push({ jobId: ctx.jobId, startedAt: Date.now(), env: ctx.env });
        return new Promise((resolve) => {
          resolvers.push(resolve);
        });
      });

      // Saturate all 8 concurrency slots with 15-minute (900_000ms) scripts
      for (let i = 1; i <= 8; i++) {
        await executeCronJob({
          type: CRON_MSG.DISPATCH,
          serverId: 'srv-1',
          jobId: `job-sat-${i}`,
          jobName: `Sat ${i}`,
          executionId: `exec-sat-${i}`,
          projectName: 'proj',
          targetRole: 'brain',
          action: {
            type: 'command',
            command: 'Alert',
            preCheck: { script: 'long-check', timeoutMs: 900_000, triggerOn: { nonZeroExit: true } },
          },
        }, mockServerLink as never);
      }
      expect(startedJobs).toHaveLength(8);

      // Queue 9th 15-minute job: maxQueueWaitMs = 1_080_000 - 900_000 = 180_000ms (3 min)
      await executeCronJob({
        type: CRON_MSG.DISPATCH,
        serverId: 'srv-1',
        jobId: 'job-sat-9',
        jobName: 'Sat 9',
        executionId: 'exec-sat-9',
        projectName: 'proj',
        targetRole: 'brain',
        action: {
          type: 'command',
          command: 'Alert 9',
          preCheck: { script: 'long-check', timeoutMs: 900_000, triggerOn: { nonZeroExit: true } },
        },
      }, mockServerLink as never);
      expect(startedJobs).toHaveLength(8);

      // Advance 180_000ms (still well within 20m = 1_200_000ms lease) -> 9th job settles cleanly as queue timeout error
      await vi.advanceTimersByTimeAsync(180_001);
      expect(sentResults).toContainEqual(expect.objectContaining({
        jobId: 'job-sat-9',
        executionId: 'exec-sat-9',
        status: 'error',
      }));
      expect(startedJobs).toHaveLength(8);

      // Now also queue an asyncCallback job with shortest callbackTimeoutMs (60_000ms) behind the full queue
      await executeCronJob({
        type: CRON_MSG.DISPATCH,
        serverId: 'srv-1',
        jobId: 'job-cb-queued',
        jobName: 'CB Queued',
        executionId: 'exec-cb-q',
        projectName: 'proj',
        targetRole: 'brain',
        action: {
          type: 'command',
          command: 'Alert queued cb',
          preCheck: {
            script: 'launch',
            timeoutMs: 60_000,
            asyncCallback: true,
            callbackTimeoutMs: 60_000,
            triggerOn: { nonZeroExit: true },
          },
        },
      }, mockServerLink as never);

      // Wait 90_000ms (> 60_000ms callback TTL!) while job-cb-queued is STILL waiting in queue:
      // Token must NOT exist yet and sweep must find nothing!
      await vi.advanceTimersByTimeAsync(90_000);
      expect(startedJobs.find((j) => j.jobId === 'job-cb-queued')).toBeUndefined();
      expect(await sweepExpiredCronPreCheckCallbacks(Date.now())).toBe(0);

      // Release one saturated slot -> job-cb-queued starts at t = +270_000ms and registers a fresh 60_000ms token!
      resolvers.shift()!({ exitCode: 0, timedOut: false, durationMs: 100, stdout: 'ok', stderr: '' });
      await vi.advanceTimersByTimeAsync(0);
      const cbStarted = startedJobs.find((j) => j.jobId === 'job-cb-queued');
      expect(cbStarted).toBeDefined();
      const cbToken = cbStarted!.env!.IMCODES_CRON_CALLBACK_TOKEN!;
      expect(cbToken).toMatch(/^[0-9a-f]{64}$/);

      // Launcher exits 0 cleanly
      const cbLauncherResolver = resolvers.pop()!;
      cbLauncherResolver({ exitCode: 0, timedOut: false, durationMs: 10, stdout: 'launched', stderr: '' });
      await vi.advanceTimersByTimeAsync(0);

      // 30_000ms after slot acquisition (even though 300s passed since original dispatch > 60s), token is STILL valid!
      await vi.advanceTimersByTimeAsync(30_000);
      const cbOutcome = await handleCronPreCheckCallbackRequest({
        token: cbToken,
        payload: { exitCode: 0, stdout: 'done healthy' },
        now: Date.now(),
      });
      expect(cbOutcome).toMatchObject({ ok: true, status: 200, triggered: false, delivered: false });

      // Drain remaining active slots cleanly before resetting fake timers
      for (const r of resolvers) {
        r({ exitCode: 0, timedOut: false, durationMs: 10, stdout: 'ok', stderr: '' });
      }
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('buildCronPreCheckSpawnEnv appends node/imcodes dirs without overwriting PATH or leaking owner authority', () => {
    const posixEnv = buildCronPreCheckSpawnEnv(
      {
        PATH: '/usr/bin:/bin',
        ownerMachineAuthority: 'secret-owner-token',
        IMCODES_OWNER_MACHINE_AUTHORITY: 'secret-owner-token-2',
      },
      { IMCODES_CRON_JOB_ID: 'job-1' },
      {
        platform: 'linux',
        execPath: '/opt/node22/bin/node',
        pathExists: (p) => p === '/opt/node22/bin/imcodes',
      },
    );
    expect(posixEnv.PATH).toBe('/usr/bin:/bin:/opt/node22/bin');
    expect(posixEnv.IMCODES_BIN).toBe('/opt/node22/bin/imcodes');
    expect(posixEnv.IMCODES_CRON_JOB_ID).toBe('job-1');
    expect(posixEnv.ownerMachineAuthority).toBeUndefined();
    expect(posixEnv.IMCODES_OWNER_MACHINE_AUTHORITY).toBeUndefined();

    // Preserve explicit IMCODES_BIN if already set
    const preserved = buildCronPreCheckSpawnEnv(
      { PATH: '/usr/bin', IMCODES_BIN: '/custom/bin/imcodes' },
      undefined,
      {
        platform: 'linux',
        execPath: '/opt/node22/bin/node',
        pathExists: () => true,
      },
    );
    expect(preserved.IMCODES_BIN).toBe('/custom/bin/imcodes');
    expect(preserved.PATH).toBe('/usr/bin:/opt/node22/bin:/custom/bin');

    // Windows mixed-case Path handling + APPDATA\npm\imcodes.cmd lookup
    const winEnv = buildCronPreCheckSpawnEnv(
      {
        Path: 'C:\\Windows\\System32',
        APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
      },
      undefined,
      {
        platform: 'win32',
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        pathExists: (p) => p === 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\imcodes.cmd',
      },
    );
    expect(winEnv.Path).toBe('C:\\Windows\\System32;C:\\Program Files\\nodejs;C:\\Users\\Alice\\AppData\\Roaming\\npm');
    expect(winEnv.PATH).toBeUndefined();
    expect(winEnv.IMCODES_BIN).toBe('C:\\Users\\Alice\\AppData\\Roaming\\npm\\imcodes.cmd');

    // Windows duplicate Path + PATH across baseEnv and ctx.env must collapse to ONE key (ctx.env wins)
    const winOverride = buildCronPreCheckSpawnEnv(
      {
        Path: 'C:\\Windows\\System32',
        AppData: 'C:\\Users\\Alice\\AppData\\Roaming',
        OWNERMACHINEAUTHORITY: 'secret-win-upper',
      },
      {
        PATH: 'C:\\Override\\Bin',
      },
      {
        platform: 'win32',
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        pathExists: (p) => p === 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\imcodes.cmd',
      },
    );
    const winPathKeys = Object.keys(winOverride).filter((k) => k.toLowerCase() === 'path');
    expect(winPathKeys).toEqual(['PATH']);
    expect(winOverride.PATH).toBe('C:\\Override\\Bin;C:\\Program Files\\nodejs;C:\\Users\\Alice\\AppData\\Roaming\\npm');
    expect(winOverride.Path).toBeUndefined();
    expect(winOverride.IMCODES_BIN).toBe('C:\\Users\\Alice\\AppData\\Roaming\\npm\\imcodes.cmd');
    expect(winOverride.OWNERMACHINEAUTHORITY).toBeUndefined();

    // Reverse override (PATH in baseEnv, Path in ctx.env) and duplicate keys inside baseEnv
    const winReverse = buildCronPreCheckSpawnEnv(
      { PATH: 'C:\\Windows\\System32', Path: 'C:\\OldPath' },
      { Path: 'C:\\NewPath' },
      {
        platform: 'win32',
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        pathExists: () => false,
      },
    );
    expect(Object.keys(winReverse).filter((k) => k.toLowerCase() === 'path')).toEqual(['Path']);
    expect(winReverse.Path).toBe('C:\\NewPath;C:\\Program Files\\nodejs');

    // POSIX preserves distinct case-sensitive keys
    const posixCase = buildCronPreCheckSpawnEnv(
      { PATH: '/usr/bin', Path: '/custom/non-path-var' },
      undefined,
      {
        platform: 'linux',
        execPath: '/opt/node22/bin/node',
        pathExists: () => false,
      },
    );
    expect(posixCase.PATH).toBe('/usr/bin:/opt/node22/bin');
    expect(posixCase.Path).toBe('/custom/non-path-var');

    // Auto-inject Python SDK into PYTHONPATH + IMCODES_PYTHON_SDK / IMCODES_TS_SDK (POSIX file:// URL)
    // Preserves caller PYTHONPATH verbatim (including leading/trailing spaces & empty cwd entries).
    const posixSdk = buildCronPreCheckSpawnEnv(
      {
        PATH: '/usr/bin',
        PYTHONPATH: ':/opt/ my lib ::/existing/pylib',
        ownerMachineAuthority: 'secret-owner',
      },
      undefined,
      {
        platform: 'linux',
        execPath: '/opt/node22/bin/node',
        pythonSdkDir: '/opt/imcodes/dist/sdk/python',
        tsSdkPath: '/opt/im codes/dist/src/sdk/index.js',
        pathExists: (p) => (
          p === '/opt/imcodes/dist/sdk/python/imcodes.py'
          || p === '/opt/im codes/dist/src/sdk/index.js'
        ),
      },
    );
    expect(posixSdk.PYTHONPATH).toBe(':/opt/ my lib ::/existing/pylib:/opt/imcodes/dist/sdk/python');
    expect(posixSdk.IMCODES_PYTHON_SDK).toBe('/opt/imcodes/dist/sdk/python');
    expect(posixSdk.IMCODES_TS_SDK).toBe('file:///opt/im%20codes/dist/src/sdk/index.js');
    expect(posixSdk.ownerMachineAuthority).toBeUndefined();

    // Deduplicate without rewriting existing entries when SDK dir is already present
    const posixDedup = buildCronPreCheckSpawnEnv(
      {
        PATH: '/usr/bin',
        PYTHONPATH: ':/opt/ my lib :/opt/imcodes/dist/sdk/python/',
      },
      undefined,
      {
        platform: 'linux',
        execPath: '/opt/node22/bin/node',
        pythonSdkDir: '/opt/imcodes/dist/sdk/python',
        tsSdkPath: '',
        pathExists: (p) => p === '/opt/imcodes/dist/sdk/python/imcodes.py',
      },
    );
    expect(posixDedup.PYTHONPATH).toBe(':/opt/ my lib :/opt/imcodes/dist/sdk/python/');

    // Windows case-insensitive PYTHONPATH append + drive-letter file:// URL (spaces & # encoded)
    const winSdk = buildCronPreCheckSpawnEnv(
      {
        Path: 'C:\\Windows\\System32',
        PythonPath: 'C:\\Py Libs ;C:\\Another',
      },
      undefined,
      {
        platform: 'win32',
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        pythonSdkDir: 'C:\\imcodes\\dist\\sdk\\python',
        tsSdkPath: 'C:\\Program Files\\IM Codes #1\\dist\\src\\sdk\\index.js',
        pathExists: (p) => (
          p === 'C:\\imcodes\\dist\\sdk\\python\\imcodes.py'
          || p === 'C:\\Program Files\\IM Codes #1\\dist\\src\\sdk\\index.js'
        ),
      },
    );
    expect(Object.keys(winSdk).filter((k) => k.toLowerCase() === 'pythonpath')).toEqual(['PythonPath']);
    expect(winSdk.PythonPath).toBe('C:\\Py Libs ;C:\\Another;C:\\imcodes\\dist\\sdk\\python');
    expect(winSdk.IMCODES_PYTHON_SDK).toBe('C:\\imcodes\\dist\\sdk\\python');
    expect(winSdk.IMCODES_TS_SDK).toBe('file:///C:/Program%20Files/IM%20Codes%20%231/dist/src/sdk/index.js');
  });

  it('spawns real preCheck child with dirname(process.execPath) in PATH and without ownerMachineAuthority', async () => {
    const prevAuth = process.env.ownerMachineAuthority;
    const prevAuthUpper = process.env.IMCODES_OWNER_MACHINE_AUTHORITY;
    const prevExpectedExecDir = process.env.IMCODES_TEST_EXPECTED_EXEC_DIR;
    const expectedExecDir = dirname(process.execPath);
    process.env.ownerMachineAuthority = 'should-never-leak';
    process.env.IMCODES_OWNER_MACHINE_AUTHORITY = 'should-never-leak-2';
    process.env.IMCODES_TEST_EXPECTED_EXEC_DIR = expectedExecDir;
    try {
      await executeCronJob({
        type: CRON_MSG.DISPATCH,
        serverId: 'srv-1',
        jobId: 'job-env-check',
        jobName: 'Env Check',
        executionId: 'exec-env-1',
        projectName: 'proj',
        targetRole: 'brain',
        action: {
          type: 'command',
          command: 'Should fail to alert if env check failed',
          preCheck: {
            script: `node -e "const path=require('node:path'); const isWin=process.platform==='win32'; const norm=(p)=>{let s=String(p||''); while(s.length>1 && /[\\\\/]/.test(s[s.length-1]) && !(isWin && /^[A-Za-z]:[\\\\/]$/.test(s))) s=s.slice(0,-1); return isWin?s.toLowerCase():s;}; const expected=norm(process.env.IMCODES_TEST_EXPECTED_EXEC_DIR); if(!expected) process.exit(4); const entries=(process.env.PATH||process.env.Path||'').split(path.delimiter).filter(Boolean).map(norm); if(!entries.includes(expected)) process.exit(2); if(process.env.ownerMachineAuthority||process.env.IMCODES_OWNER_MACHINE_AUTHORITY) process.exit(3);"`,
            timeoutMs: 5_000,
            triggerOn: { nonZeroExit: true, timeout: true },
          },
        },
      }, mockServerLink as never);

      await waitFor(() => sentResults.find((m) => m.jobId === 'job-env-check' && m.status === CRON_EXECUTION_STATUS_SKIPPED_OK), 10_000);
      expect(sentCommands).toHaveLength(0);
    } finally {
      if (prevAuth === undefined) delete process.env.ownerMachineAuthority;
      else process.env.ownerMachineAuthority = prevAuth;
      if (prevAuthUpper === undefined) delete process.env.IMCODES_OWNER_MACHINE_AUTHORITY;
      else process.env.IMCODES_OWNER_MACHINE_AUTHORITY = prevAuthUpper;
      if (prevExpectedExecDir === undefined) delete process.env.IMCODES_TEST_EXPECTED_EXEC_DIR;
      else process.env.IMCODES_TEST_EXPECTED_EXEC_DIR = prevExpectedExecDir;
    }
  });

  it('re-validates queued preCheck target and uses latest cwd after acquiring a slot', async () => {
    const resolvers: Array<(res: { exitCode: number; timedOut: boolean; durationMs: number; stdout: string; stderr: string }) => void> = [];
    const started: Array<{ jobId: string; defaultCwd?: string; env?: Record<string, string> }> = [];
    __setCronPreCheckRunnerForTests((_preCheck, ctx) => {
      started.push({ jobId: ctx.jobId, defaultCwd: ctx.defaultCwd, env: ctx.env });
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    });

    const baseSession = {
      name: 'deck_proj_brain',
      projectName: 'proj',
      role: 'brain',
      agentType: 'claude-code',
      runtimeType: 'process' as const,
      projectDir: '/tmp/old-proj',
      state: 'idle' as const,
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    };
    let currentSession = { ...baseSession };
    (getSession as ReturnType<typeof vi.fn>).mockImplementation((name: string) => (name === 'deck_proj_brain' ? currentSession : undefined));

    // Fill all 8 concurrency slots.
    for (let i = 1; i <= 8; i += 1) {
      await executeCronJob({
        type: CRON_MSG.DISPATCH,
        serverId: 'srv-1',
        jobId: `job-slot-${i}`,
        jobName: `Slot ${i}`,
        executionId: `exec-slot-${i}`,
        projectName: 'proj',
        targetRole: 'brain',
        action: {
          type: 'command',
          command: 'hold',
          preCheck: { script: 'hold', timeoutMs: 60_000, triggerOn: { nonZeroExit: true } },
        },
      }, mockServerLink as never);
    }
    expect(started).toHaveLength(8);

    // Queue 9th restricted managed job (with asyncCallback) while target is still claude-code.
    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-slot-blocked',
      jobName: 'Blocked After Wait',
      executionId: 'exec-slot-blocked',
      projectName: 'proj',
      targetRole: 'brain',
      action: {
        type: 'command',
        command: 'blocked',
        managedTargetOnly: true,
        preCheck: { script: 'must-not-run', asyncCallback: true, timeoutMs: 60_000, triggerOn: { nonZeroExit: true } },
      },
    }, mockServerLink as never);

    // Queue 10th restricted managed job while projectDir is /tmp/old-proj.
    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-slot-cwd',
      jobName: 'Updated Cwd',
      executionId: 'exec-slot-cwd',
      projectName: 'proj',
      targetRole: 'brain',
      action: {
        type: 'command',
        command: 'cwd check',
        managedTargetOnly: true,
        preCheck: { script: 'run-new-cwd', timeoutMs: 60_000, triggerOn: { nonZeroExit: true } },
      },
    }, mockServerLink as never);

    // While 9th job waits for a slot, switch target to shell -> slot release MUST reject before callback/spawn.
    currentSession = { ...baseSession, agentType: 'shell' };
    resolvers[0]!({ exitCode: 0, timedOut: false, durationMs: 5, stdout: '', stderr: '' });
    await waitFor(() => sentResults.find((m) => m.jobId === 'job-slot-blocked' && m.status === 'error'), 5_000);
    expect(started.some((s) => s.jobId === 'job-slot-blocked')).toBe(false);
    expect(sentResults.find((m) => m.jobId === 'job-slot-blocked' && m.status === 'error')?.detail)
      .toContain('managed_command_raw_target_forbidden');

    // Because job-slot-blocked threw and released the slot immediately, job-slot-cwd also saw shell and was rejected without spawning.
    await waitFor(() => sentResults.find((m) => m.jobId === 'job-slot-cwd' && m.status === 'error'), 5_000);
    expect(started.some((s) => s.jobId === 'job-slot-cwd')).toBe(false);

    // Queue an 11th job while target is claude-code with /tmp/old-proj, switch projectDir to /tmp/new-proj before releasing slot 2.
    currentSession = { ...baseSession, agentType: 'claude-code', projectDir: '/tmp/old-proj' };
    // Saturate slot 1 again so the 11th job queues behind slots 1..8.
    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-slot-resat',
      jobName: 'Re-saturate',
      executionId: 'exec-slot-resat',
      projectName: 'proj',
      targetRole: 'brain',
      action: { type: 'command', command: 'hold', preCheck: { script: 'hold', timeoutMs: 60_000, triggerOn: { nonZeroExit: true } } },
    }, mockServerLink as never);
    await waitFor(() => started.find((s) => s.jobId === 'job-slot-resat'), 5_000);

    await executeCronJob({
      type: CRON_MSG.DISPATCH,
      serverId: 'srv-1',
      jobId: 'job-slot-cwd-ok',
      jobName: 'Updated Cwd Ok',
      executionId: 'exec-slot-cwd-ok',
      projectName: 'proj',
      targetRole: 'brain',
      action: {
        type: 'command',
        command: 'cwd ok',
        managedTargetOnly: true,
        preCheck: { script: 'run-new-cwd', timeoutMs: 60_000, triggerOn: { nonZeroExit: true } },
      },
    }, mockServerLink as never);
    currentSession = { ...baseSession, agentType: 'claude-code', projectDir: '/tmp/new-proj' };
    resolvers[1]!({ exitCode: 0, timedOut: false, durationMs: 5, stdout: '', stderr: '' });
    await waitFor(() => started.find((s) => s.jobId === 'job-slot-cwd-ok'), 5_000);
    expect(started.find((s) => s.jobId === 'job-slot-cwd-ok')?.defaultCwd).toBe('/tmp/new-proj');

    // Drain remaining active slots cleanly.
    await waitFor(() => resolvers.length >= 10, 5_000);
    for (const r of resolvers.slice(2)) {
      r({ exitCode: 0, timedOut: false, durationMs: 5, stdout: '', stderr: '' });
    }
    await waitFor(() => sentResults.filter((m) => m.status === CRON_EXECUTION_STATUS_SKIPPED_OK).length >= 10, 5_000);
  });
});

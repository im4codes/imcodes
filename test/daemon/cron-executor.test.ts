import { CHAT_MESSAGE_ORIGINS, USER_MESSAGE_ORIGIN_FIELDS } from '../../shared/chat-message-origin.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Hoisted mocks ─────────────────────────────────────────────────────────────

vi.mock('../../src/store/session-store.js', () => ({
  getSession: vi.fn(),
  listSessions: vi.fn(() => []),
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  sessionName: vi.fn((project: string, role: string) => `deck_${project}_${role}`),
  getTransportRuntime: vi.fn(),
  ensureTransportRuntimeAvailable: vi.fn(),
}));

vi.mock('../../src/agent/detect.js', () => ({
  detectStatusAsync: vi.fn(),
}));

vi.mock('../../src/agent/tmux.js', () => ({
  sendKeys: vi.fn(),
}));

vi.mock('../../src/daemon/p2p-orchestrator.js', () => ({
  startP2pRun: vi.fn(),
}));

const { timelineOn, timelineEmit } = vi.hoisted(() => ({
  timelineOn: vi.fn(),
  timelineEmit: vi.fn(),
}));
const cronProcessSendMock = vi.fn().mockResolvedValue(undefined);
vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: {
    on: timelineOn,
    emit: timelineEmit,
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

// ── Imports (after mocks) ─────────────────────────────────────────────────────

import {
  __setCronProcessCommandSenderForTests,
  __setCronSendDispatcherForTests,
  executeCronJob,
} from '../../src/daemon/cron-executor.js';
import { getSession, listSessions } from '../../src/store/session-store.js';
import { resolveCronTargetForProject } from '../../src/daemon/cron-target-resolver.js';
import {
  ensureTransportRuntimeAvailable,
  getTransportRuntime,
  sessionName,
} from '../../src/agent/session-manager.js';
import { detectStatusAsync } from '../../src/agent/detect.js';
import { sendKeys } from '../../src/agent/tmux.js';
import { startP2pRun } from '../../src/daemon/p2p-orchestrator.js';
import {
  CRON_COMPLETION_POLICY,
  CRON_CONTROL_CONTRACT,
  CRON_MSG,
  registerCronControlAction,
  type CronCommandAction,
  type CronDispatchMessage,
} from '../../shared/cron-types.js';
import {
  OWNER_MACHINE_AUTHORITY_FIELD,
  SHARED_MACHINE_AUTHORITY_ACTOR_KIND,
  SHARED_MACHINE_AUTHORITY_FIELD,
} from '../../shared/shared-machine-authority.js';
import {
  clearProcessSharedMachineAuthoritiesForTests,
  readProcessSharedMachineAuthority,
} from '../../src/daemon/shared-machine-authority-context.js';
import type { SharedActorEnvelope } from '../../shared/tab-sharing.js';
import logger from '../../src/util/logger.js';
import { resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

const mockServerLink = {
  send: vi.fn(),
  sendTimelineEvent: vi.fn(),
  daemonVersion: '0.1.0',
} as any;

function makeMsg(overrides: Partial<CronDispatchMessage> = {}): CronDispatchMessage {
  return {
    type: CRON_MSG.DISPATCH,
    jobId: 'job-1',
    jobName: 'nightly-review',
    serverId: 'srv-1',
    projectName: 'myapp',
    targetRole: 'brain',
    action: { type: 'command', command: 'review the codebase' },
    ...overrides,
  };
}

function makeSession(overrides: Record<string, unknown> = {}) {
  return {
    name: 'deck_myapp_brain',
    agentType: 'claude-code',
    state: 'running',
    projectName: 'myapp',
    projectDir: '/home/user/myapp',
    ...overrides,
  };
}

function selfManagedAction(
  scheduleId: string,
  command: string,
  completionPolicy = CRON_COMPLETION_POLICY.RECURRING,
): CronCommandAction {
  const registered = registerCronControlAction(
    { type: 'command', command, selfManaged: true },
    scheduleId,
    completionPolicy,
  );
  if (!registered.ok) throw new Error(registered.reason);
  return registered.action;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('executeCronJob', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetTransportQueueStoreForTests();
    (sessionName as ReturnType<typeof vi.fn>).mockImplementation(
      (project: string, role: string) => `deck_${project}_${role}`,
    );
    timelineOn.mockReturnValue(() => {});
    (ensureTransportRuntimeAvailable as ReturnType<typeof vi.fn>).mockReset().mockResolvedValue(undefined);
    __setCronProcessCommandSenderForTests(cronProcessSendMock);
  });

  // 1. Command to idle process session
  it('routes an idle process cron command through the common process send boundary', async () => {
    const session = makeSession();
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(session);
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');

    await executeCronJob(makeMsg(), mockServerLink);

    expect(cronProcessSendMock).toHaveBeenCalledWith(
      'deck_myapp_brain',
      'review the codebase',
      expect.objectContaining({ userMessageMetadata: expect.objectContaining({ cronRun: expect.any(Object) }) }),
    );
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it('does not send a command twice when the same execution is replayed after delivery', async () => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession());
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');
    const occurrence = makeMsg({ executionId: 'exec-replayed-command' });

    await executeCronJob(occurrence, mockServerLink);
    await executeCronJob(occurrence, mockServerLink);

    expect(cronProcessSendMock).toHaveBeenCalledTimes(1);
    expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: CRON_MSG.COMMAND_RESULT,
      executionId: 'exec-replayed-command',
      status: 'dispatched',
      detail: 'Cron execution already accepted; duplicate dispatch ignored',
    }));
  });

  it('queues busy process execution with zero skip and dedupes replays once durably queued', async () => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession());
    (detectStatusAsync as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce('streaming')
      .mockResolvedValueOnce('idle');
    cronProcessSendMock.mockResolvedValueOnce('queued');
    const occurrence = makeMsg({
      executionId: 'exec-busy-then-idle',
      action: { type: 'command', command: 'review the codebase', onlyWhenIdle: true },
    });

    // 1. Busy -> enqueues with forceQueue + queue deliveryMode + canonical commandId (no skipped_busy drop)
    await executeCronJob(occurrence, mockServerLink);
    expect(cronProcessSendMock).toHaveBeenCalledTimes(1);
    expect(cronProcessSendMock).toHaveBeenCalledWith(
      'deck_myapp_brain',
      'review the codebase',
      expect.objectContaining({
        commandId: 'cron:job-1:exec-busy-then-idle',
        deliveryMode: 'queue',
        forceQueue: true,
        onTyped: expect.any(Function),
        onSuperseded: expect.any(Function),
      }),
    );
    expect(mockServerLink.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: CRON_MSG.COMMAND_RESULT,
      executionId: 'exec-busy-then-idle',
      status: 'dispatched',
      ledgerState: 'delivered',
      detail: expect.stringContaining('Queued for immediate delivery'),
    }));

    // 2. Replayed after durable enqueue -> ignored as duplicate with ledgerState='delivered'
    await executeCronJob(occurrence, mockServerLink);
    expect(cronProcessSendMock).toHaveBeenCalledTimes(1);
    expect(mockServerLink.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: CRON_MSG.COMMAND_RESULT,
      executionId: 'exec-busy-then-idle',
      status: 'dispatched',
      ledgerState: 'delivered',
      detail: 'Cron execution already accepted; duplicate dispatch ignored',
    }));
  });

  it('distinguishes accepted in-flight vs failed vs delivered in cron_dispatch_ledger across duplicate probes', async () => {
    const { getTransportQueueStore } = await import('../../src/daemon/transport-queue-store.js');
    resetTransportQueueStoreForTests();
    const store = getTransportQueueStore();

    // 1. Pre-delivery permanent failure (session not found) -> replay returns failed error, never falsely dispatched
    (getSession as ReturnType<typeof vi.fn>).mockReturnValueOnce(null);
    await executeCronJob(makeMsg({ executionId: 'exec-ledger-missing-sess' }), mockServerLink);
    expect(mockServerLink.send).toHaveBeenLastCalledWith(expect.objectContaining({
      executionId: 'exec-ledger-missing-sess',
      status: 'error',
    }));
    await executeCronJob(makeMsg({ executionId: 'exec-ledger-missing-sess' }), mockServerLink);
    expect(mockServerLink.send).toHaveBeenLastCalledWith(expect.objectContaining({
      executionId: 'exec-ledger-missing-sess',
      status: 'error',
      ledgerState: 'failed',
    }));

    // 2. Accepted/queued transport dispatch before queue delivery -> replay reports ledgerState='accepted' without re-sending
    const sendSpy = vi.fn().mockResolvedValue('queued');
    const mockRuntime = {
      send: sendSpy,
      getStatus: () => 'streaming',
      hasPendingAskQuestion: () => true,
      pendingEntries: [],
      providerSessionId: 'p-1',
    };
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(mockRuntime);
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession({ runtimeType: 'transport' }));

    // 2. Durably queued transport dispatch reports ledgerState='delivered' immediately -> replay dedupes without re-sending
    await executeCronJob(makeMsg({ executionId: 'exec-ledger-queued', action: { type: 'command', command: 'queued work', onlyWhenIdle: false } }), mockServerLink);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(store.getCronDispatchRecord('job-1', 'exec-ledger-queued')?.state).toBe('delivered');

    await executeCronJob(makeMsg({ executionId: 'exec-ledger-queued', action: { type: 'command', command: 'queued work', onlyWhenIdle: false } }), mockServerLink);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(mockServerLink.send).toHaveBeenLastCalledWith(expect.objectContaining({
      executionId: 'exec-ledger-queued',
      status: 'dispatched',
      ledgerState: 'delivered',
    }));
  });

  it('reports a process session send failure instead of leaving the cron execution unresolved', async () => {
    const sendError = new Error('tmux write failed');
    cronProcessSendMock.mockRejectedValueOnce(sendError);
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession());
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');

    await expect(executeCronJob(makeMsg({ executionId: 'exec-process-failure' }), mockServerLink))
      .resolves.toBeUndefined();

    expect(mockServerLink.send).toHaveBeenCalledWith({
      type: CRON_MSG.COMMAND_RESULT,
      jobId: 'job-1',
      executionId: 'exec-process-failure',
      status: 'error',
      detail: 'Cron process session send failed for deck_myapp_brain: tmux write failed',
    });
    expect(logger.error).toHaveBeenCalledWith(
      { jobId: 'job-1', sessionName: 'deck_myapp_brain', error: sendError },
      'Cron: process session send failed',
    );
  });

  it('keeps hard rules in the static system contract and sends tagged task data each occurrence', async () => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession());
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');

    const occurrence = makeMsg({
      jobId: 'job-progress-1',
      jobName: 'Check implementation progress',
      cronExpr: '*/10 * * * *',
      timezone: 'Asia/Shanghai',
      expiresAt: Date.parse('2026-07-12T00:00:00Z'),
      action: selfManagedAction('job-progress-1', 'Inspect the current progress.'),
    });
    await executeCronJob({ ...occurrence, executionId: 'run-1' }, mockServerLink);
    await executeCronJob({ ...occurrence, executionId: 'run-2' }, mockServerLink);

    const prompts = cronProcessSendMock.mock.calls.map((call) => call[1] as string);
    expect(prompts).toHaveLength(2);
    for (const [index, prompt] of prompts.entries()) {
      expect(prompt).toMatch(/^<imcodes-cron-control /);
      expect(prompt).toContain('\nInspect the current progress.\n</imcodes-cron-control>');
      expect(prompt).toContain('"contractRef":"supervision_cron_control_v3"');
      expect(prompt).toContain('"scheduleId":"job-progress-1"');
      expect(prompt).toContain('"completionPolicy":"recurring"');
      expect(prompt).toContain(`"executionId":"run-${index + 1}"`);
      expect(prompt).not.toContain('Do not add web fetches, curl requests, or other network checks');
      expect(prompt).not.toContain('first non-empty line, stop immediately');
      expect(prompt).not.toContain('Always produce one final response');
      expect(prompt).not.toContain('This wrapped run is a user-authorized scheduled execution.');
    }
    expect(prompts[1]).not.toContain('"contractId"');
    expect(prompts.join('\n').match(/supervision_cron_control_v3/g)).toHaveLength(2);
    for (const [index, call] of cronProcessSendMock.mock.calls.entries()) {
      expect(call[2]).toEqual({
        commandId: `cron:job-progress-1:run-${index + 1}`,
        cronOrder: expect.any(Number),
        deliveryMode: 'queue',
        onTyped: expect.any(Function),
        onSuperseded: expect.any(Function),
        onAborted: expect.any(Function),
        onPreWriteError: expect.any(Function),
        userMessageMetadata: {
          allowDuplicate: true,
          memoryExcluded: true,
          // A scheduled run renders as a system message, not the human's input.
          [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.SYSTEM,
          cronRun: expect.objectContaining({
            scheduleId: 'job-progress-1',
            name: 'Check implementation progress',
            cronExpr: '*/10 * * * *',
            timezone: 'Asia/Shanghai',
            taskBody: 'Inspect the current progress.',
            status: 'dispatched',
          }),
        },
      });
    }
  });

  it('allows an until-complete schedule to self-cancel only after its overall goal completes', async () => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession());
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');

    await executeCronJob(makeMsg({
      jobId: 'job-bounded-1',
      completionPolicy: CRON_COMPLETION_POLICY.UNTIL_COMPLETE,
      action: selfManagedAction(
        'job-bounded-1',
        'Keep working toward the release.',
        CRON_COMPLETION_POLICY.UNTIL_COMPLETE,
      ),
    }), mockServerLink);

    expect(cronProcessSendMock.mock.calls[0][1]).toContain('"completionPolicy":"until_complete"');
    expect(cronProcessSendMock.mock.calls[0][1]).not.toContain('Call cron_cancel_self');
    expect(cronProcessSendMock.mock.calls[0][1]).not.toContain('force=true');
  });

  it.each([
    ['missing authoritative body', { type: 'command', command: '', selfManaged: true }, 'missing_authoritative_body'],
    ['missing authoritative contract', { type: 'command', command: 'task', selfManaged: true }, 'missing_authoritative_contract'],
    ['unknown version', {
      type: 'command', command: 'task', selfManaged: true,
      cronControl: { ...CRON_CONTROL_CONTRACT, scheduleId: 'job-invalid', version: 9 },
    }, 'unknown_contract_version'],
    ['task id mismatch', {
      type: 'command', command: 'task', selfManaged: true,
      cronControl: { ...CRON_CONTROL_CONTRACT, scheduleId: 'other-job' },
    }, 'task_id_mismatch'],
    ['tampered ref', {
      type: 'command', command: 'task', selfManaged: true,
      cronControl: { ...CRON_CONTROL_CONTRACT, scheduleId: 'job-invalid', contractId: 'unknown_v9' },
    }, 'tampered_contract_ref'],
  ] as const)('fails closed for %s', async (_label, action, reason) => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession());
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');

    await executeCronJob(makeMsg({
      jobId: 'job-invalid',
      action: action as CronCommandAction,
    }), mockServerLink);

    expect(cronProcessSendMock).not.toHaveBeenCalled();
    expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: CRON_MSG.COMMAND_RESULT,
      jobId: 'job-invalid',
      status: 'error',
      detail: `Cron registered control rejected: ${reason}`,
    }));
  });

  it.each(['shell', 'script'] as const)('does not inject MCP controls into %s commands', async (agentType) => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession({ agentType }));
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');

    await executeCronJob(makeMsg({
      jobId: 'job-raw-1',
      action: selfManagedAction('job-raw-1', 'printf ready'),
    }), mockServerLink);

    expect(cronProcessSendMock).toHaveBeenCalledWith(
      'deck_myapp_brain',
      'printf ready',
      expect.objectContaining({ userMessageMetadata: expect.objectContaining({ cronRun: expect.any(Object) }) }),
    );
  });

  // 2. Command to streaming session — queues with forceQueue (no skip)
  it('queues command with forceQueue when process session is streaming', async () => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession());
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('streaming');
    cronProcessSendMock.mockResolvedValueOnce('queued');

    await executeCronJob(makeMsg(), mockServerLink);

    expect(sendKeys).not.toHaveBeenCalled();
    expect(cronProcessSendMock).toHaveBeenCalledWith(
      'deck_myapp_brain',
      'review the codebase',
      expect.objectContaining({
        commandId: 'cron:job-1:dispatch',
        deliveryMode: 'queue',
        forceQueue: true,
      }),
    );
    expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: CRON_MSG.COMMAND_RESULT,
      jobId: 'job-1',
      status: 'dispatched',
      ledgerState: 'delivered',
    }));
  });

  // 3. Command to thinking session — skips (busy)
  it('skips command when session is thinking', async () => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession());
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('thinking');

    await executeCronJob(makeMsg(), mockServerLink);

    expect(sendKeys).not.toHaveBeenCalled();
  });

  // 4. Command to tool_running session — skips (busy)
  it('skips command when session is tool_running', async () => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession());
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('tool_running');

    await executeCronJob(makeMsg(), mockServerLink);

    expect(sendKeys).not.toHaveBeenCalled();
  });

  // 5. Command to permission session — skips (busy)
  it('skips command when session is permission', async () => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession());
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('permission');

    await executeCronJob(makeMsg(), mockServerLink);

    expect(sendKeys).not.toHaveBeenCalled();
  });

  // 6. Command to idle session (unknown/failed status detection) — proceeds
  it('proceeds when status detection fails (unknown status)', async () => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession());
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('tmux gone'));

    await executeCronJob(makeMsg(), mockServerLink);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.stringContaining('status detection failed'),
    );
    expect(cronProcessSendMock).toHaveBeenCalledWith(
      'deck_myapp_brain',
      'review the codebase',
      expect.objectContaining({ userMessageMetadata: expect.objectContaining({ cronRun: expect.any(Object) }) }),
    );
  });

  // 7. Command to error session — proceeds (recovery)
  it('proceeds when session status is error (recovery)', async () => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession());
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('error');

    await executeCronJob(makeMsg(), mockServerLink);

    expect(cronProcessSendMock).toHaveBeenCalledWith(
      'deck_myapp_brain',
      'review the codebase',
      expect.objectContaining({ userMessageMetadata: expect.objectContaining({ cronRun: expect.any(Object) }) }),
    );
  });

  // 8. Command to nonexistent session — skips, logs warning
  it('skips when target session does not exist', async () => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(null);

    await executeCronJob(makeMsg(), mockServerLink);

    expect(sendKeys).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionName: 'deck_myapp_brain' }),
      expect.stringContaining('not found'),
    );
  });

  // 9. Invalid target role — skips, logs warning
  it('skips when target role is invalid', async () => {
    await executeCronJob(makeMsg({ targetRole: 'invalid_role' }), mockServerLink);

    expect(getSession).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ targetRole: 'invalid_role' }),
      expect.stringContaining('invalid target role'),
    );
  });

  // 10. Transport session — skips busy check, calls runtime.send()
  it('sends the authoritative task body as tagged user data without per-turn system metadata', async () => {
    const mockRuntime = {
      providerSessionId: 'connected-provider-session',
      send: vi.fn().mockReturnValue('sent'),
    };
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(
      makeSession({ runtimeType: 'transport', agentType: 'codex-sdk' }),
    );
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(mockRuntime);

    await executeCronJob(makeMsg({
      jobId: 'job-registered-transport',
      executionId: 'run-transport-1',
      action: selfManagedAction('job-registered-transport', 'Inspect transport progress.'),
    }), mockServerLink);

    const [prompt, clientMessageId, attachments, preamble, metadata] = mockRuntime.send.mock.calls[0];
    expect(prompt).toContain('"contractRef":"supervision_cron_control_v3"');
    expect(prompt).toContain('\nInspect transport progress.\n</imcodes-cron-control>');
    expect(clientMessageId).toBe('cron:job-registered-transport:run-transport-1:attempt:1');
    expect(metadata).toEqual({
      timelineCommitted: true,
      messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      commandId: 'cron:job-registered-transport:run-transport-1:attempt:1',
      cronOrder: expect.any(Number),
      deliveryMode: 'queue',
      nonEvictable: true,
      noExpiry: true,
      cronRun: expect.objectContaining({
        scheduleId: 'job-registered-transport',
        contractId: 'supervision_cron_control_v3',
        contractVersion: 3,
      }),
    });
  });

  it.each([undefined, true])('queues busy transport commands with idle-only %s without cancelling and confirms durable queue receipt', async (onlyWhenIdle) => {
    const runtime = {
      providerSessionId: 'bound',
      getStatus: vi.fn(() => 'streaming'),
      send: vi.fn().mockResolvedValue('queued'),
      cancel: vi.fn(),
    };
    vi.mocked(getSession).mockReturnValue(makeSession({ runtimeType: 'transport', agentType: 'codex-sdk' }));
    vi.mocked(getTransportRuntime).mockReturnValue(runtime as any);
    await executeCronJob(makeMsg({ action: { type: 'command', command: 'daily check', onlyWhenIdle } }), mockServerLink);
    expect(runtime.cancel).not.toHaveBeenCalled();
    expect(runtime.send).toHaveBeenCalledWith(
      'daily check',
      'cron:job-1:dispatch:attempt:1',
      undefined,
      undefined,
      expect.objectContaining({
        commandId: 'cron:job-1:dispatch:attempt:1',
        deliveryMode: 'queue',
        nonEvictable: true,
        noExpiry: true,
      }),
    );
    expect(mockServerLink.send).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'dispatched',
      ledgerState: 'delivered',
      detail: expect.stringContaining('Queued for immediate delivery'),
    }));
  });

  it('honors the explicit manual-command opt-out for process sessions too', async () => {
    vi.mocked(getSession).mockReturnValue(makeSession({ runtimeType: 'process' }));
    vi.mocked(detectStatusAsync).mockResolvedValue('streaming');
    await executeCronJob(makeMsg({ action: { type: 'command', command: 'check', onlyWhenIdle: false } }), mockServerLink);
    expect(cronProcessSendMock).toHaveBeenCalled();
    expect(detectStatusAsync).not.toHaveBeenCalled();
  });

  it('self-managed cron dispatches with append and cancels busy target session only if provider lacks native append', async () => {
    const cancelMock = vi.fn().mockResolvedValue(undefined);
    const mockRuntime = {
      providerSessionId: 'connected-provider-session',
      getStatus: vi.fn().mockReturnValue('streaming'),
      cancel: cancelMock,
      provider: {
        capabilities: {
          activeDelegationNotification: 'native',
        },
        notifyActiveDelegation: vi.fn(),
      },
      send: vi.fn().mockReturnValue('queued'),
    };
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(
      makeSession({ runtimeType: 'transport', agentType: 'codex-sdk' }),
    );
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(mockRuntime);

    // Native append supported: does not cancel
    await executeCronJob(makeMsg({
      jobId: 'job-registered-transport-busy-append',
      executionId: 'run-transport-busy-1',
      action: { ...selfManagedAction('job-registered-transport-busy-append', 'In-flight check.'), onlyWhenIdle: false },
    }), mockServerLink);

    expect(cancelMock).not.toHaveBeenCalled();
    expect(mockRuntime.send).toHaveBeenCalledWith(
      expect.stringContaining('In-flight check.'),
      'cron:job-registered-transport-busy-append:run-transport-busy-1:attempt:1',
      undefined,
      undefined,
      expect.objectContaining({ deliveryMode: 'append' }),
    );

    // Unsupported append: cancels session first (stop mode)
    (mockRuntime.provider as any).capabilities.activeDelegationNotification = 'unsupported';
    await executeCronJob(makeMsg({
      jobId: 'job-registered-transport-busy-no-append',
      executionId: 'run-transport-busy-2',
      action: { ...selfManagedAction('job-registered-transport-busy-no-append', 'In-flight check 2.'), onlyWhenIdle: false },
    }), mockServerLink);

    expect(cancelMock).toHaveBeenCalledOnce();
  });

  it('waits in FIFO without cancel, duplicate id, or premature result even after the question closes mid-turn, then collects only after transport.queue.delivery', async () => {
    vi.useFakeTimers();
    try {
      const handlers: Array<(event: any) => void> = [];
      timelineOn.mockImplementation((fn: (event: any) => void) => {
        handlers.push(fn);
        return () => {
          const idx = handlers.indexOf(fn);
          if (idx >= 0) handlers.splice(idx, 1);
        };
      });
      timelineEmit.mockImplementation((sessionId: string, type: string, payload: Record<string, unknown>) => {
        const evt = { sessionId, type, payload, ts: Date.now() };
        for (const fn of [...handlers]) fn(evt);
      });
      const { TransportSessionRuntime } = await import('../../src/agent/transport-session-runtime.js');
      const { AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES } = await import('../../shared/agent-delegation.js');
      let toolCb: ((s: string, t: any) => void) | null = null;
      let completeCb: ((s: string, m: any) => void) | null = null;
      const cancelProviderMock = vi.fn().mockResolvedValue(undefined);
      const sendProviderMock = vi.fn().mockResolvedValue(undefined);
      const provider = {
        id: 'agy-sdk',
        connectionMode: 'persistent',
        sessionOwnership: 'provider',
        capabilities: {
          streaming: true,
          toolCalling: true,
          approval: false,
          sessionRestore: false,
          multiTurn: true,
          attachments: false,
          contextSupport: 'full-normalized-context-injection',
          activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.UNSUPPORTED,
        },
        connect: vi.fn(),
        disconnect: vi.fn(),
        send: sendProviderMock,
        cancel: cancelProviderMock,
        createSession: vi.fn().mockResolvedValue('agy-cron-sess'),
        endSession: vi.fn(),
        onDelta: () => () => undefined,
        onComplete: (cb: (s: string, m: any) => void) => { completeCb = cb; return () => { completeCb = null; }; },
        onError: () => () => undefined,
        onApprovalRequest: () => () => undefined,
        onStatus: () => () => undefined,
        onUsage: () => () => undefined,
        onToolCall: (cb: (s: string, t: any) => void) => { toolCb = cb; return () => { toolCb = null; }; },
        respondApproval: vi.fn().mockResolvedValue(undefined),
      } as any;

      const runtime = new TransportSessionRuntime(provider, 'deck_myapp_brain');
      await runtime.initialize({ sessionKey: 'deck_myapp_brain' } as never);
      expect(runtime.send('turn waiting on question', 'cron-ask-base')).toBe('sent');
      await Promise.resolve();
      await Promise.resolve();
      toolCb?.('agy-cron-sess', { id: 'ask-cron-1', name: 'ask_question', status: 'running' });
      expect(runtime.hasPendingAskQuestion()).toBe(true);

      const cancelSpy = vi.spyOn(runtime, 'cancel');
      const sendSpy = vi.spyOn(runtime, 'send');
      (getSession as ReturnType<typeof vi.fn>).mockReturnValue(
        makeSession({ runtimeType: 'transport', agentType: 'agy-sdk' }),
      );
      (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(runtime);

      // 1. Registered no-native-append cron queues while question is open (no cancel)
      await executeCronJob(makeMsg({
        jobId: 'job-cron-no-append-ask',
        executionId: 'run-cron-ask-1',
        action: { ...selfManagedAction('job-cron-no-append-ask', 'Keep checking.'), onlyWhenIdle: false },
      }), mockServerLink);

      expect(cancelSpy).not.toHaveBeenCalled();
      expect(cancelProviderMock).not.toHaveBeenCalled();
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('Keep checking.'),
        'cron:job-cron-no-append-ask:run-cron-ask-1:attempt:1',
        undefined,
        undefined,
        expect.objectContaining({ deliveryMode: 'queue' }),
      );
      expect(runtime.pendingEntries.map((e) => e.clientMessageId)).toEqual([
        'cron:job-cron-no-append-ask:run-cron-ask-1:attempt:1',
      ]);

      // 2. Question completes mid-turn while Turn 1 is STILL running, then advance past 13m+60s retry window
      toolCb?.('agy-cron-sess', { id: 'ask-cron-1', name: 'ask_question', status: 'complete' });
      expect(runtime.hasPendingAskQuestion()).toBe(false);
      await vi.advanceTimersByTimeAsync(14 * 60_000 + 60_000);
      expect(cancelSpy).not.toHaveBeenCalled();
      expect(cancelProviderMock).not.toHaveBeenCalled();
      expect(sendSpy).toHaveBeenCalledTimes(1); // no second send or second ID!
      expect(runtime.pendingEntries.map((e) => e.clientMessageId)).toEqual([
        'cron:job-cron-no-append-ask:run-cron-ask-1:attempt:1',
      ]);

      // 3. Earlier Turn 1 / answer turn assistant.text + idle BEFORE transport.queue.delivery must NOT emit final reply or error
      timelineEmit('deck_myapp_brain', 'assistant.text', { text: 'earlier turn output' });
      timelineEmit('deck_myapp_brain', 'session.state', { state: 'idle' });
      expect(mockServerLink.send).not.toHaveBeenCalledWith(expect.objectContaining({
        jobId: 'job-cron-no-append-ask',
        type: CRON_MSG.COMMAND_RESULT,
        detail: 'earlier turn output',
      }));
      expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
        jobId: 'job-cron-no-append-ask',
        type: CRON_MSG.COMMAND_RESULT,
        status: 'dispatched',
        ledgerState: 'delivered',
      }));

      // 4. Turn 1 completes -> runtime drains FIFO -> transport.queue.delivery fires -> cron turn completes with real output
      completeCb?.('agy-cron-sess', { id: 'turn1-done', role: 'assistant', text: 'earlier turn output', timestamp: Date.now() });
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      await Promise.resolve();
      expect(sendProviderMock).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(sendProviderMock.mock.calls[1])).toContain('Keep checking.');

      timelineEmit('deck_myapp_brain', 'assistant.text', { text: 'cron real output' });
      timelineEmit('deck_myapp_brain', 'session.state', { state: 'idle' });
      expect(mockServerLink.send).toHaveBeenCalledWith({
        type: CRON_MSG.COMMAND_RESULT,
        jobId: 'job-cron-no-append-ask',
        executionId: 'run-cron-ask-1',
        detail: 'cron real output',
      });
      completeCb?.('agy-cron-sess', { id: 'cron-done', role: 'assistant', text: 'cron real output', timestamp: Date.now() });

      // 5. onlyWhenIdle: true queues cleanly (no skipped_busy) when pending question is active
      expect(runtime.send('turn with pending ask for idle check', 'cron-idle-check-base')).toBe('sent');
      await Promise.resolve();
      await Promise.resolve();
      toolCb?.('agy-cron-sess', { id: 'ask-cron-idle', name: 'ask_question', status: 'running' });
      expect(runtime.hasPendingAskQuestion()).toBe(true);
      await executeCronJob(makeMsg({
        jobId: 'job-cron-idle-only-ask',
        executionId: 'run-cron-ask-idle',
        action: { ...selfManagedAction('job-cron-idle-only-ask', 'Only idle.'), onlyWhenIdle: true },
      }), mockServerLink);
      expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
        jobId: 'job-cron-idle-only-ask',
        status: 'dispatched',
        ledgerState: 'delivered',
      }));
      expect(runtime.pendingEntries.some((e) => e.clientMessageId === 'cron:job-cron-idle-only-ask:run-cron-ask-idle:attempt:1')).toBe(true);

      // 6. Queued cron cancelled from queue while waiting reports error without waiting forever
      await executeCronJob(makeMsg({
        jobId: 'job-cron-queued-cancel',
        executionId: 'run-cron-cancel-1',
        action: { ...selfManagedAction('job-cron-queued-cancel', 'Cancel me.'), onlyWhenIdle: false },
      }), mockServerLink);
      timelineEmit('deck_myapp_brain', 'session.state', {
        state: 'running',
        dropReason: 'user_cleared',
        pendingMessageEntries: [],
      });
      expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
        type: CRON_MSG.COMMAND_RESULT,
        jobId: 'job-cron-queued-cancel',
        executionId: 'run-cron-cancel-1',
        status: 'error',
        detail: expect.stringContaining('user_cleared'),
      }));

      completeCb?.('agy-cron-sess', { id: 'idle-check-done', role: 'assistant', text: 'done', timestamp: Date.now() });
      await runtime.kill().catch(() => {});
    } finally {
      timelineEmit.mockReset();
      vi.useRealTimers();
    }
  });

  it('defers cron into QUEUE (no APPEND, no cancel) when agy-sdk is idle with open native ask_question and drains once cleared', async () => {
    vi.useFakeTimers();
    try {
      const { TransportSessionRuntime } = await import('../../src/agent/transport-session-runtime.js');
      let pendingNativeQ = true;
      let completeCb: ((s: string, m: any) => void) | null = null;
      let statusCb: ((s: string, st: any) => void) | null = null;
      const sendProviderMock = vi.fn().mockResolvedValue(undefined);
      const cancelProviderMock = vi.fn().mockResolvedValue(undefined);
      const notifyActiveDelegationMock = vi.fn().mockResolvedValue('delivered');
      const provider = {
        id: 'agy-sdk',
        connectionMode: 'persistent',
        sessionOwnership: 'provider',
        capabilities: {
          streaming: true,
          toolCalling: true,
          approval: false,
          sessionRestore: false,
          multiTurn: true,
          attachments: false,
          contextSupport: 'full-normalized-context-injection',
          activeDelegationNotification: 'native',
        },
        hasPendingQuestion: () => pendingNativeQ,
        notifyActiveDelegation: notifyActiveDelegationMock,
        connect: vi.fn(),
        disconnect: vi.fn(),
        send: sendProviderMock,
        cancel: cancelProviderMock,
        createSession: vi.fn().mockResolvedValue('agy-idle-ask-sess'),
        endSession: vi.fn(),
        onDelta: () => () => undefined,
        onComplete: (cb: (s: string, m: any) => void) => { completeCb = cb; return () => { completeCb = null; }; },
        onError: () => () => undefined,
        onApprovalRequest: () => () => undefined,
        onStatus: (cb: (s: string, st: any) => void) => { statusCb = cb; return () => { statusCb = null; }; },
        onUsage: () => () => undefined,
        onToolCall: () => () => undefined,
        respondApproval: vi.fn().mockResolvedValue(undefined),
      } as any;

      const runtime = new TransportSessionRuntime(provider, 'deck_myapp_brain');
      await runtime.initialize({ sessionKey: 'deck_myapp_brain' } as never);
      expect(runtime.getStatus()).toBe('idle');
      expect(runtime.hasPendingAskQuestion()).toBe(true);

      (getSession as ReturnType<typeof vi.fn>).mockReturnValue(
        makeSession({ runtimeType: 'transport', agentType: 'agy-sdk' }),
      );
      (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(runtime);

      // 1. onlyWhenIdle: true queues (no skipped_busy) even when idle with pending_question
      await executeCronJob(makeMsg({
        jobId: 'job-agy-idle-ask-skip',
        executionId: 'run-agy-skip',
        action: { ...selfManagedAction('job-agy-idle-ask-skip', 'Inspect'), onlyWhenIdle: true },
      }), mockServerLink);
      expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
        jobId: 'job-agy-idle-ask-skip',
        status: 'dispatched',
        ledgerState: 'delivered',
      }));
      expect(sendProviderMock).not.toHaveBeenCalled();

      // 2. Self-managed cron with onlyWhenIdle: false also queues via QUEUE (never APPEND, never cancel) when native ask_question is open
      await executeCronJob(makeMsg({
        jobId: 'job-agy-idle-ask-queue',
        executionId: 'run-agy-queue',
        action: { ...selfManagedAction('job-agy-idle-ask-queue', '长任务巡检'), onlyWhenIdle: false },
      }), mockServerLink);
      expect(notifyActiveDelegationMock).not.toHaveBeenCalled();
      expect(cancelProviderMock).not.toHaveBeenCalled();
      expect(sendProviderMock).not.toHaveBeenCalled();
      expect(runtime.pendingEntries.map((e) => e.clientMessageId)).toEqual([
        'cron:job-agy-idle-ask-skip:run-agy-skip:attempt:1',
        'cron:job-agy-idle-ask-queue:run-agy-queue:attempt:1',
      ]);

      // 3. Question clears and provider signals idle -> queued crons drain in separate turns (never merged)
      pendingNativeQ = false;
      statusCb?.('agy-idle-ask-sess', { status: null, label: null });
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      expect(sendProviderMock).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(sendProviderMock.mock.calls[0])).toContain('Inspect');
      expect(JSON.stringify(sendProviderMock.mock.calls[0])).not.toContain('长任务巡检');

      completeCb?.('agy-idle-ask-sess', { id: 'm-cron-ok', role: 'assistant', text: 'ok', timestamp: Date.now() });
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      expect(sendProviderMock).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(sendProviderMock.mock.calls[1])).toContain('长任务巡检');
      completeCb?.('agy-idle-ask-sess', { id: 'm-cron-ok-2', role: 'assistant', text: 'ok-2', timestamp: Date.now() });
      await runtime.kill().catch(() => {});
    } finally {
      timelineEmit.mockReset();
      vi.useRealTimers();
    }
  });

  it('settles a queued cron execution without queueHandoff when transient SQLite enqueue fails before direct delivery', async () => {
    const { TransportSessionRuntime } = await import('../../src/agent/transport-session-runtime.js');
    const { getTransportQueueStore } = await import('../../src/daemon/transport-queue-store.js');
    resetTransportQueueStoreForTests();
    const store = getTransportQueueStore();

    let completeCb: ((sid: string, msg: any) => void) | null = null;
    let toolCb: ((sid: string, tool: any) => void) | null = null;
    let pendingQ = false;
    let seq = 0;
    const listeners = new Set<(event: any) => void>();
    const prevOn = (timelineOn as any).getMockImplementation?.();

    const provider = {
      id: 'codex-sdk',
      connectionMode: 'persistent',
      sessionOwnership: 'provider',
      capabilities: {
        streaming: true,
        toolCalling: true,
        approval: false,
        sessionRestore: false,
        multiTurn: true,
        attachments: false,
        contextSupport: 'full-normalized-context-injection',
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
      send: vi.fn().mockResolvedValue(undefined),
      cancel: vi.fn().mockResolvedValue(undefined),
      cancelAndWait: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockResolvedValue('agy-cron-nohandoff'),
      endSession: vi.fn().mockResolvedValue(undefined),
      hasPendingQuestion: vi.fn(() => pendingQ),
      onDelta: () => () => {},
      onComplete: (cb: (sid: string, msg: any) => void) => { completeCb = cb; return () => { completeCb = null; }; },
      onError: () => () => {},
      onApprovalRequest: () => {},
      onStatus: () => () => {},
      onUsage: () => () => {},
      onToolCall: (cb: (sid: string, tool: any) => void) => { toolCb = cb; return () => { toolCb = null; }; },
      respondApproval: vi.fn().mockResolvedValue(undefined),
    };

    const runtime = new TransportSessionRuntime(provider as any, 'deck_myapp_brain');
    await runtime.initialize({ sessionKey: 'deck_myapp_brain', providerId: 'codex-sdk' });
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(
      makeSession({ runtimeType: 'transport', agentType: 'codex-sdk' }),
    );
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(runtime);

    timelineOn.mockImplementation((cb: (event: any) => void) => {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    });
    timelineEmit.mockImplementation((sessionId: string, type: string, payload: Record<string, unknown>, opts?: { source?: string; confidence?: string }) => {
      const event = {
        eventId: `evt-${++seq}`,
        sessionId,
        ts: Date.now(),
        seq,
        epoch: 1,
        type,
        payload,
        source: opts?.source ?? 'daemon',
        confidence: opts?.confidence ?? 'high',
      };
      for (const cb of [...listeners]) cb(event);
    });

    const enqueueSpy = vi.spyOn(store, 'enqueueWithCapacityEviction').mockImplementationOnce(() => {
      throw new Error('transient sqlite failure');
    });

    try {
      expect(runtime.send('turn 1', 'turn-1-id')).toBe('sent');
      for (let i = 0; i < 50 && (provider.send as ReturnType<typeof vi.fn>).mock.calls.length < 1; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(provider.send).toHaveBeenCalledTimes(1);

      pendingQ = true;
      toolCb?.('agy-cron-nohandoff', { id: 'ask-nohandoff', name: 'ask_question', status: 'running' });

      await executeCronJob(makeMsg({
        jobId: 'job-cron-nohandoff',
        executionId: 'run-cron-nohandoff-1',
        action: { ...selfManagedAction('job-cron-nohandoff', 'Check without SQLite handoff.'), onlyWhenIdle: false },
      }), mockServerLink);

      // P0-4: SQLite enqueue failure for a cron entry must throw and report error
      // without adding an unpersisted in-memory entry or confirming ledgerState: 'delivered'.
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
      expect(provider.cancel).not.toHaveBeenCalled();
      expect(runtime.pendingEntries).toHaveLength(0);
      expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
        jobId: 'job-cron-nohandoff',
        executionId: 'run-cron-nohandoff-1',
        status: 'error',
      }));
      expect(mockServerLink.send).not.toHaveBeenCalledWith(expect.objectContaining({
        jobId: 'job-cron-nohandoff',
        executionId: 'run-cron-nohandoff-1',
        ledgerState: 'delivered',
      }));
      expect(listeners.size).toBe(0);
    } finally {
      enqueueSpy.mockRestore();
      await runtime.kill().catch(() => {});
      if (prevOn) timelineOn.mockImplementation(prevOn);
      else timelineOn.mockReset();
      timelineEmit.mockReset();
      resetTransportQueueStoreForTests();
    }
  });

  it('settles a queued cron execution with error when real dispatch fails via runtime failure or store.markFailed snapshot', async () => {
    const { TransportSessionRuntime } = await import('../../src/agent/transport-session-runtime.js');
    const { getTransportQueueStore } = await import('../../src/daemon/transport-queue-store.js');
    resetTransportQueueStoreForTests();
    const store = getTransportQueueStore();

    let deltaCb: ((sid: string, d: any) => void) | null = null;
    let completeCb: ((sid: string, msg: any) => void) | null = null;
    let errorCb: ((sid: string, err: any) => void) | null = null;
    let toolCb: ((sid: string, tool: any) => void) | null = null;
    let pendingQ = false;
    let seq = 0;
    const listeners = new Set<(event: any) => void>();
    const prevOn = (timelineOn as any).getMockImplementation?.();

    const sendMock = vi.fn(async (sid: string) => {
      // Turn 2 (queued cron drain) produces provider output then fails non-recoverably before admission resolves.
      if (sendMock.mock.calls.length === 2) {
        deltaCb?.(sid, { messageId: 'delta-mf-2', type: 'text', delta: 'x', role: 'assistant' });
        errorCb?.(sid, { code: 'PROVIDER_ERROR', message: 'provider dispatch aborted', recoverable: false });
        throw new Error('provider dispatch aborted');
      }
    });

    const provider = {
      id: 'codex-sdk',
      connectionMode: 'persistent',
      sessionOwnership: 'provider',
      capabilities: {
        streaming: true,
        toolCalling: true,
        approval: false,
        sessionRestore: false,
        multiTurn: true,
        attachments: false,
        contextSupport: 'full-normalized-context-injection',
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
      send: sendMock,
      cancel: vi.fn().mockResolvedValue(undefined),
      cancelAndWait: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockResolvedValue('agy-cron-markfailed'),
      endSession: vi.fn().mockResolvedValue(undefined),
      hasPendingQuestion: vi.fn(() => pendingQ),
      onDelta: (cb: (sid: string, d: any) => void) => { deltaCb = cb; return () => { deltaCb = null; }; },
      onComplete: (cb: (sid: string, msg: any) => void) => { completeCb = cb; return () => { completeCb = null; }; },
      onError: (cb: (sid: string, err: any) => void) => { errorCb = cb; return () => { errorCb = null; }; },
      onApprovalRequest: () => {},
      onStatus: () => () => {},
      onUsage: () => () => {},
      onToolCall: (cb: (sid: string, tool: any) => void) => { toolCb = cb; return () => { toolCb = null; }; },
      respondApproval: vi.fn().mockResolvedValue(undefined),
    };

    const runtime = new TransportSessionRuntime(provider as any, 'deck_myapp_brain');
    await runtime.initialize({ sessionKey: 'deck_myapp_brain', providerId: 'codex-sdk' });
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(
      makeSession({ runtimeType: 'transport', agentType: 'codex-sdk' }),
    );
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(runtime);

    timelineOn.mockImplementation((cb: (event: any) => void) => {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    });
    timelineEmit.mockImplementation((sessionId: string, type: string, payload: Record<string, unknown>, opts?: { source?: string; confidence?: string }) => {
      const event = {
        eventId: `evt-${++seq}`,
        sessionId,
        ts: Date.now(),
        seq,
        epoch: 1,
        type,
        payload,
        source: opts?.source ?? 'daemon',
        confidence: opts?.confidence ?? 'high',
      };
      for (const cb of [...listeners]) cb(event);
    });

    try {
      expect(runtime.send('turn 1', 'turn-1-mf')).toBe('sent');
      for (let i = 0; i < 50 && sendMock.mock.calls.length < 1; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(sendMock).toHaveBeenCalledTimes(1);

      pendingQ = true;
      toolCb?.('agy-cron-markfailed', { id: 'ask-mf', name: 'ask_question', status: 'running' });

      await executeCronJob(makeMsg({
        jobId: 'job-cron-markfailed',
        executionId: 'run-cron-mf-1',
        action: { ...selfManagedAction('job-cron-markfailed', 'Trigger real markFailed settlement.'), onlyWhenIdle: false },
      }), mockServerLink);

      expect(runtime.pendingEntries).toHaveLength(1);

      // Finish Turn 1 so runtime drains the queued cron entry into Turn 2, where provider emits delta then fails non-recoverably.
      pendingQ = false;
      toolCb?.('agy-cron-markfailed', { id: 'ask-mf', name: 'ask_question', status: 'complete' });
      completeCb?.('agy-cron-markfailed', { id: 'turn-1-done', role: 'assistant', text: 'turn 1 complete', timestamp: Date.now() });

      for (let i = 0; i < 50 && listeners.size > 0; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(sendMock).toHaveBeenCalledTimes(2);
      expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
        type: CRON_MSG.COMMAND_RESULT,
        jobId: 'job-cron-markfailed',
        executionId: 'run-cron-mf-1',
        status: 'error',
        detail: expect.stringContaining('provider_error:PROVIDER_ERROR'),
      }));
      expect(listeners.size).toBe(0);

      // Also verify real SQLite store.markFailed(..., 'dispatch_failed') failedMessageEntries snapshot without top-level dropReason.
      expect(runtime.send('turn 3', 'turn-3-mf')).toBe('sent');
      for (let i = 0; i < 50 && sendMock.mock.calls.length < 3; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      pendingQ = true;
      toolCb?.('agy-cron-markfailed', { id: 'ask-snap-mf', name: 'ask_question', status: 'running' });
      await executeCronJob(makeMsg({
        jobId: 'job-cron-snapshot-mf',
        executionId: 'run-cron-snap-mf-1',
        action: { ...selfManagedAction('job-cron-snapshot-mf', 'Check failedMessageEntries snapshot.'), onlyWhenIdle: false },
      }), mockServerLink);

      const snap = store.markFailed(
        'deck_myapp_brain',
        'cron:job-cron-snapshot-mf:run-cron-snap-mf-1:attempt:1',
        'dispatch_failed',
      );
      expect(snap.failedMessageEntries?.map((e) => e.clientMessageId)).toContain(
        'cron:job-cron-snapshot-mf:run-cron-snap-mf-1:attempt:1',
      );
      timelineEmit('deck_myapp_brain', 'session.state', {
        state: 'running',
        failedMessageEntries: snap.failedMessageEntries,
      });

      for (let i = 0; i < 50 && listeners.size > 0; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
        type: CRON_MSG.COMMAND_RESULT,
        jobId: 'job-cron-snapshot-mf',
        executionId: 'run-cron-snap-mf-1',
        status: 'error',
        detail: expect.stringContaining('dispatch_failed'),
      }));
      expect(listeners.size).toBe(0);
    } finally {
      await runtime.kill().catch(() => {});
      if (prevOn) timelineOn.mockImplementation(prevOn);
      else timelineOn.mockReset();
      timelineEmit.mockReset();
      resetTransportQueueStoreForTests();
    }
  });

  it('settles a queued cron execution with error when provider rejects send() directly with SESSION_NOT_FOUND (Promise-only, no onError) while preserving CONNECTION_LOST recovery', async () => {
    const { TransportSessionRuntime } = await import('../../src/agent/transport-session-runtime.js');
    const { getTransportQueueStore } = await import('../../src/daemon/transport-queue-store.js');
    resetTransportQueueStoreForTests();
    const store = getTransportQueueStore();

    let completeCb: ((sid: string, msg: any) => void) | null = null;
    let errorCb: ((sid: string, err: any) => void) | null = null;
    let toolCb: ((sid: string, tool: any) => void) | null = null;
    let pendingQ = false;
    let seq = 0;
    const listeners = new Set<(event: any) => void>();
    const prevOn = (timelineOn as any).getMockImplementation?.();

    const sendMock = vi.fn(async () => {
      // Turn 2 (cron drain after Turn 1): Codex-style direct Promise rejection with SESSION_NOT_FOUND, NO delta and NO onError
      if (sendMock.mock.calls.length === 2) {
        const err = new Error('Codex SDK session closed: agy-cron-promise-reject');
        (err as any).code = 'SESSION_NOT_FOUND';
        (err as any).recoverable = false;
        throw err;
      }
      // Turn 4 (pre-acceptance onError test): stay pending until errorCb fires
      if (sendMock.mock.calls.length === 4) {
        return new Promise<void>(() => {});
      }
      // Turn 6 (CONNECTION_LOST control): reject pre-acceptance with CONNECTION_LOST
      if (sendMock.mock.calls.length === 6) {
        const err = new Error('Codex app-server not connected');
        (err as any).code = 'CONNECTION_LOST';
        (err as any).recoverable = false;
        throw err;
      }
    });

    const provider = {
      id: 'codex-sdk',
      connectionMode: 'persistent',
      sessionOwnership: 'provider',
      capabilities: {
        streaming: true,
        toolCalling: true,
        approval: false,
        sessionRestore: false,
        multiTurn: true,
        attachments: false,
        contextSupport: 'full-normalized-context-injection',
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
      send: sendMock,
      cancel: vi.fn().mockResolvedValue(undefined),
      cancelAndWait: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockResolvedValue('agy-cron-promise-reject'),
      endSession: vi.fn().mockResolvedValue(undefined),
      hasPendingQuestion: vi.fn(() => pendingQ),
      onDelta: () => () => {},
      onComplete: (cb: (sid: string, msg: any) => void) => { completeCb = cb; return () => { completeCb = null; }; },
      onError: (cb: (sid: string, err: any) => void) => { errorCb = cb; return () => { errorCb = null; }; },
      onApprovalRequest: () => {},
      onStatus: () => () => {},
      onUsage: () => () => {},
      onToolCall: (cb: (sid: string, tool: any) => void) => { toolCb = cb; return () => { toolCb = null; }; },
      respondApproval: vi.fn().mockResolvedValue(undefined),
    };

    const runtime = new TransportSessionRuntime(provider as any, 'deck_myapp_brain');
    await runtime.initialize({ sessionKey: 'deck_myapp_brain', providerId: 'codex-sdk' });
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(
      makeSession({ runtimeType: 'transport', agentType: 'codex-sdk' }),
    );
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(runtime);

    timelineOn.mockImplementation((cb: (event: any) => void) => {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    });
    timelineEmit.mockImplementation((sessionId: string, type: string, payload: Record<string, unknown>, opts?: { source?: string; confidence?: string }) => {
      const event = {
        eventId: `evt-${++seq}`,
        sessionId,
        ts: Date.now(),
        seq,
        epoch: 1,
        type,
        payload,
        source: opts?.source ?? 'daemon',
        confidence: opts?.confidence ?? 'high',
      };
      for (const cb of [...listeners]) cb(event);
    });

    // Wire real runtime.onStatusChange -> timelineEmitter (like session-manager)
    runtime.onStatusChange = (status) => {
      timelineEmit('deck_myapp_brain', 'session.state', { state: status });
    };

    try {
      // 1. Promise-only rejection (Codex SESSION_NOT_FOUND, no delta, no onError)
      expect(runtime.send('turn 1', 'turn-1-snf')).toBe('sent');
      for (let i = 0; i < 50 && sendMock.mock.calls.length < 1; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      pendingQ = true;
      toolCb?.('agy-cron-promise-reject', { id: 'ask-snf', name: 'ask_question', status: 'running' });

      await executeCronJob(makeMsg({
        jobId: 'job-cron-snf',
        executionId: 'run-cron-snf-1',
        action: { ...selfManagedAction('job-cron-snf', 'Reject via Promise SESSION_NOT_FOUND.'), onlyWhenIdle: false },
      }), mockServerLink);

      pendingQ = false;
      toolCb?.('agy-cron-promise-reject', { id: 'ask-snf', name: 'ask_question', status: 'complete' });
      completeCb?.('agy-cron-promise-reject', { id: 'turn-1-done', role: 'assistant', text: 'turn 1 complete', timestamp: Date.now() });

      for (let i = 0; i < 50 && listeners.size > 0; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(sendMock).toHaveBeenCalledTimes(2);
      const snfResults = mockServerLink.send.mock.calls
        .map((c) => c[0])
        .filter((m: any) => m?.type === CRON_MSG.COMMAND_RESULT && m?.jobId === 'job-cron-snf');
      expect(snfResults).toEqual([
        expect.objectContaining({
          type: CRON_MSG.COMMAND_RESULT,
          jobId: 'job-cron-snf',
          executionId: 'run-cron-snf-1',
          status: 'dispatched',
          ledgerState: 'delivered',
        }),
        expect.objectContaining({
          type: CRON_MSG.COMMAND_RESULT,
          jobId: 'job-cron-snf',
          executionId: 'run-cron-snf-1',
          status: 'error',
          detail: expect.stringContaining('SESSION_NOT_FOUND'),
        }),
      ]);
      expect(listeners.size).toBe(0);
      expect(runtime.pendingEntries).toEqual([]);
      expect(store.readSnapshot('deck_myapp_brain', 'verify-snf').failedMessageEntries.map((e) => e.clientMessageId))
        .toContain('cron:job-cron-snf:run-cron-snf-1:attempt:1');
      expect(store.readSnapshot('deck_myapp_brain', 'verify-snf').pendingMessageEntries.map((e) => e.clientMessageId))
        .not.toContain('cron:job-cron-snf:run-cron-snf-1:attempt:1');

      // 2. Pre-acceptance onError (!providerStarted && !providerAccepted) also settles cleanly once
      expect(runtime.send('turn 3', 'turn-3-pre')).toBe('sent');
      for (let i = 0; i < 50 && sendMock.mock.calls.length < 3; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      pendingQ = true;
      toolCb?.('agy-cron-promise-reject', { id: 'ask-pre', name: 'ask_question', status: 'running' });

      await executeCronJob(makeMsg({
        jobId: 'job-cron-pre-onerror',
        executionId: 'run-cron-pre-1',
        action: { ...selfManagedAction('job-cron-pre-onerror', 'Reject via pre-accept onError.'), onlyWhenIdle: false },
      }), mockServerLink);

      pendingQ = false;
      toolCb?.('agy-cron-promise-reject', { id: 'ask-pre', name: 'ask_question', status: 'complete' });
      completeCb?.('agy-cron-promise-reject', { id: 'turn-3-done', role: 'assistant', text: 'turn 3 complete', timestamp: Date.now() });

      for (let i = 0; i < 50 && sendMock.mock.calls.length < 4; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      errorCb?.('agy-cron-promise-reject', { code: 'PROVIDER_ERROR', message: 'pre-accept onError abort', recoverable: false });

      for (let i = 0; i < 50 && listeners.size > 0; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(sendMock).toHaveBeenCalledTimes(4);
      const preResults = mockServerLink.send.mock.calls
        .map((c) => c[0])
        .filter((m: any) => m?.type === CRON_MSG.COMMAND_RESULT && m?.jobId === 'job-cron-pre-onerror');
      expect(preResults).toEqual([
        expect.objectContaining({
          type: CRON_MSG.COMMAND_RESULT,
          jobId: 'job-cron-pre-onerror',
          executionId: 'run-cron-pre-1',
          status: 'dispatched',
          ledgerState: 'delivered',
        }),
        expect.objectContaining({
          type: CRON_MSG.COMMAND_RESULT,
          jobId: 'job-cron-pre-onerror',
          executionId: 'run-cron-pre-1',
          status: 'error',
          detail: expect.stringContaining('provider_error:PROVIDER_ERROR'),
        }),
      ]);
      expect(listeners.size).toBe(0);

      // 3. Control: CONNECTION_LOST hands off to relaunch recovery without emitting premature failure
      expect(runtime.send('turn 5', 'turn-5-conn')).toBe('sent');
      for (let i = 0; i < 50 && sendMock.mock.calls.length < 5; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      pendingQ = true;
      toolCb?.('agy-cron-promise-reject', { id: 'ask-conn', name: 'ask_question', status: 'running' });

      await executeCronJob(makeMsg({
        jobId: 'job-cron-conn-lost',
        executionId: 'run-cron-conn-1',
        action: { ...selfManagedAction('job-cron-conn-lost', 'Wait through CONNECTION_LOST recovery.'), onlyWhenIdle: false },
      }), mockServerLink);

      pendingQ = false;
      toolCb?.('agy-cron-promise-reject', { id: 'ask-conn', name: 'ask_question', status: 'complete' });
      completeCb?.('agy-cron-promise-reject', { id: 'turn-5-done', role: 'assistant', text: 'turn 5 complete', timestamp: Date.now() });

      for (let i = 0; i < 50 && sendMock.mock.calls.length < 6; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      await new Promise((r) => setTimeout(r, 30));
      const connResults = mockServerLink.send.mock.calls
        .map((c) => c[0])
        .filter((m: any) => m?.type === CRON_MSG.COMMAND_RESULT && m?.jobId === 'job-cron-conn-lost');
      expect(connResults).toEqual([
        expect.objectContaining({
          type: CRON_MSG.COMMAND_RESULT,
          jobId: 'job-cron-conn-lost',
          executionId: 'run-cron-conn-1',
          status: 'dispatched',
          ledgerState: 'delivered',
        }),
      ]);
      expect(listeners.size).toBe(1);
      const connSnap = store.readSnapshot('deck_myapp_brain', 'verify-conn');
      expect(connSnap.pendingMessageEntries.map((e) => e.clientMessageId))
        .toContain('cron:job-cron-conn-lost:run-cron-conn-1:attempt:1');
      expect(connSnap.failedMessageEntries.map((e) => e.clientMessageId))
        .not.toContain('cron:job-cron-conn-lost:run-cron-conn-1:attempt:1');

      // Simulate relaunched turn delivering the preserved cron entry
      timelineEmit('deck_myapp_brain', 'transport.queue.delivery', {
        clientMessageId: 'cron:job-cron-conn-lost:run-cron-conn-1:attempt:1',
      });
      timelineEmit('deck_myapp_brain', 'assistant.text', { text: 'recovered cron output' });
      timelineEmit('deck_myapp_brain', 'session.state', { state: 'idle' });
      expect(mockServerLink.send).toHaveBeenCalledWith({
        type: CRON_MSG.COMMAND_RESULT,
        jobId: 'job-cron-conn-lost',
        executionId: 'run-cron-conn-1',
        detail: 'recovered cron output',
      });
      expect(listeners.size).toBe(0);
    } finally {
      await runtime.kill().catch(() => {});
      if (prevOn) timelineOn.mockImplementation(prevOn);
      else timelineOn.mockReset();
      timelineEmit.mockReset();
      resetTransportQueueStoreForTests();
    }
  });

  it('sends command to transport session via runtime.send(), skipping busy check', async () => {
    const mockRuntime = {
      providerSessionId: 'connected-provider-session',
      send: vi.fn().mockReturnValue('sent'),
    };
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(
      makeSession({ runtimeType: 'transport' }),
    );
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(mockRuntime);

    await executeCronJob(makeMsg(), mockServerLink);

    expect(detectStatusAsync).not.toHaveBeenCalled();
    expect(mockRuntime.send).toHaveBeenCalledWith(
      'review the codebase', 'cron:job-1:dispatch:attempt:1', undefined, undefined,
      expect.objectContaining({ timelineCommitted: true }),
    );
    expect(typeof mockRuntime.send.mock.calls[0][0]).toBe('string');
    expect(sendKeys).not.toHaveBeenCalled();
    expect(timelineEmit).toHaveBeenCalledWith(
      'deck_myapp_brain',
      'user.message',
      expect.objectContaining({
        text: 'review the codebase',
        allowDuplicate: true,
        cronRun: expect.objectContaining({ scheduleId: 'job-1', taskBody: 'review the codebase' }),
      }),
      { source: 'daemon', confidence: 'high' },
    );
  });

  it('defers timeline cron card emission to transport runtime delivery when queued (no phantom card)', async () => {
    const mockRuntime = {
      providerSessionId: 'connected-provider-session',
      send: vi.fn().mockReturnValue('queued'),
    };
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(
      makeSession({ runtimeType: 'transport' }),
    );
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(mockRuntime);

    await executeCronJob(makeMsg(), mockServerLink);

    expect(mockRuntime.send).toHaveBeenCalledWith(
      'review the codebase', 'cron:job-1:dispatch:attempt:1', undefined, undefined,
      expect.objectContaining({
        timelineCommitted: true,
        deliveryMode: 'queue',
        nonEvictable: true,
        noExpiry: true,
        cronRun: expect.objectContaining({ scheduleId: 'job-1' }),
      }),
    );
    expect(timelineEmit).not.toHaveBeenCalledWith(
      'deck_myapp_brain',
      'user.message',
      expect.anything(),
      expect.anything(),
    );
  });

  it('retries a recoverable transport failure after one minute only when no tool ran', async () => {
    vi.useFakeTimers();
    let handler: ((event: any) => void) | undefined;
    timelineOn.mockImplementation((fn: (event: any) => void) => {
      handler = fn;
      return () => {};
    });
    const mockRuntime = {
      providerSessionId: 'connected-provider-session',
      getStatus: vi.fn(() => 'idle'),
      cancel: vi.fn().mockResolvedValue(undefined),
      send: vi.fn().mockReturnValue('sent'),
    };
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(
      makeSession({ runtimeType: 'transport', agentType: 'opencode-sdk' }),
    );
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(mockRuntime);

    await executeCronJob(makeMsg({ executionId: 'exec-retry-safe' }), mockServerLink);
    handler?.({
      sessionId: 'deck_myapp_brain',
      type: 'assistant.text',
      payload: {
        text: '⚠️ OpenCode was unresponsive and was automatically recovered.',
        providerErrorCode: 'CANCELLED',
        providerErrorRecoverable: true,
      },
    });
    handler?.({ sessionId: 'deck_myapp_brain', type: 'session.state', payload: { state: 'idle' } });

    expect(mockServerLink.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: CRON_MSG.COMMAND_RESULT,
    }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mockRuntime.send).toHaveBeenNthCalledWith(
      2,
      'review the codebase',
      'cron:job-1:exec-retry-safe:attempt:2',
      undefined,
      undefined,
      expect.objectContaining({ timelineCommitted: true }),
    );
    expect(timelineEmit).toHaveBeenCalledTimes(1);
    expect(mockRuntime.cancel).not.toHaveBeenCalled();

    handler?.({ sessionId: 'deck_myapp_brain', type: 'assistant.text', payload: { text: 'done after retry' } });
    handler?.({ sessionId: 'deck_myapp_brain', type: 'session.state', payload: { state: 'idle' } });
    expect(mockServerLink.send).toHaveBeenCalledWith({
      type: CRON_MSG.COMMAND_RESULT,
      jobId: 'job-1',
      executionId: 'exec-retry-safe',
      detail: 'done after retry',
    });
    vi.useRealTimers();
  });

  it('does not replay a recoverable cron failure after tool side effects', async () => {
    vi.useFakeTimers();
    let handler: ((event: any) => void) | undefined;
    timelineOn.mockImplementation((fn: (event: any) => void) => {
      handler = fn;
      return () => {};
    });
    const mockRuntime = {
      providerSessionId: 'connected-provider-session',
      getStatus: vi.fn(() => 'idle'),
      cancel: vi.fn().mockResolvedValue(undefined),
      send: vi.fn().mockReturnValue('sent'),
    };
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(
      makeSession({ runtimeType: 'transport', agentType: 'opencode-sdk' }),
    );
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(mockRuntime);

    await executeCronJob(makeMsg({ executionId: 'exec-no-duplicate' }), mockServerLink);
    handler?.({ sessionId: 'deck_myapp_brain', type: 'tool.result', payload: { output: 'side effect complete' } });
    handler?.({
      sessionId: 'deck_myapp_brain',
      type: 'assistant.text',
      payload: {
        text: '⚠️ Error: fetch failed',
        providerErrorCode: 'CONNECTION_LOST',
        providerErrorRecoverable: true,
      },
    });
    handler?.({ sessionId: 'deck_myapp_brain', type: 'session.state', payload: { state: 'idle' } });

    expect(mockServerLink.send).toHaveBeenCalledWith({
      type: CRON_MSG.COMMAND_RESULT,
      jobId: 'job-1',
      executionId: 'exec-no-duplicate',
      status: 'error',
      detail: '⚠️ Error: fetch failed',
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mockRuntime.send).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it('subscribes before transport dispatch so an immediate result is not lost', async () => {
    let handler: ((event: any) => void) | undefined;
    timelineOn.mockImplementation((fn: (event: any) => void) => {
      handler = fn;
      return () => {};
    });
    const mockRuntime = {
      providerSessionId: 'connected-provider-session',
      getStatus: vi.fn(() => 'idle'),
      cancel: vi.fn().mockResolvedValue(undefined),
      send: vi.fn(() => {
        handler?.({ sessionId: 'deck_myapp_brain', type: 'assistant.text', payload: { text: 'immediate result' } });
        handler?.({ sessionId: 'deck_myapp_brain', type: 'session.state', payload: { state: 'idle' } });
        return 'sent';
      }),
    };
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(
      makeSession({ runtimeType: 'transport', agentType: 'opencode-sdk' }),
    );
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(mockRuntime);

    await executeCronJob(makeMsg({ executionId: 'exec-immediate' }), mockServerLink);

    expect(mockServerLink.send).toHaveBeenCalledWith({
      type: CRON_MSG.COMMAND_RESULT,
      jobId: 'job-1',
      executionId: 'exec-immediate',
      detail: 'immediate result',
    });
  });

  it('stops after three side-effect-free timed-out attempts and reports the timeout', async () => {
    vi.useFakeTimers();
    timelineOn.mockImplementation(() => () => {});
    const mockRuntime = {
      providerSessionId: 'connected-provider-session',
      getStatus: vi.fn(() => 'idle'),
      cancel: vi.fn().mockResolvedValue(undefined),
      send: vi.fn().mockReturnValue('sent'),
    };
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(
      makeSession({ runtimeType: 'transport', agentType: 'opencode-sdk' }),
    );
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(mockRuntime);

    await executeCronJob(makeMsg({ executionId: 'exec-timeout-budget' }), mockServerLink);
    await vi.advanceTimersByTimeAsync(13 * 60_000 + 60_000);
    await vi.advanceTimersByTimeAsync(13 * 60_000 + 60_000);
    await vi.advanceTimersByTimeAsync(13 * 60_000);

    expect(mockRuntime.send).toHaveBeenCalledTimes(3);
    expect(mockServerLink.send).toHaveBeenCalledWith({
      type: CRON_MSG.COMMAND_RESULT,
      jobId: 'job-1',
      executionId: 'exec-timeout-budget',
      status: 'error',
      detail: 'Cron command timed out waiting for response from deck_myapp_brain',
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mockRuntime.send).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  // 11. Missing transport runtime — restores exact session before sending
  it('restores a missing transport runtime before sending the cron command', async () => {
    const mockRuntime = {
      providerSessionId: 'restored-provider-session',
      send: vi.fn().mockReturnValue('sent'),
    };
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(
      makeSession({ runtimeType: 'transport', agentType: 'opencode-sdk' }),
    );
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
    (ensureTransportRuntimeAvailable as ReturnType<typeof vi.fn>).mockResolvedValue(mockRuntime);

    await executeCronJob(makeMsg(), mockServerLink);

    expect(ensureTransportRuntimeAvailable).toHaveBeenCalledOnce();
    expect(ensureTransportRuntimeAvailable).toHaveBeenCalledWith('deck_myapp_brain');
    expect(mockRuntime.send).toHaveBeenCalledOnce();
    expect(mockRuntime.send).toHaveBeenCalledWith(
      'review the codebase', 'cron:job-1:dispatch:attempt:1', undefined, undefined,
      expect.objectContaining({ timelineCommitted: true }),
    );
    expect(sendKeys).not.toHaveBeenCalled();
    expect(mockServerLink.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: CRON_MSG.COMMAND_RESULT,
      status: 'error',
    }));
  });

  it('replaces an unbound transport runtime before sending the cron command', async () => {
    const unboundRuntime = { send: vi.fn().mockReturnValue('sent') };
    const restoredRuntime = {
      providerSessionId: 'restored-provider-session',
      send: vi.fn().mockReturnValue('sent'),
    };
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(
      makeSession({ runtimeType: 'transport', agentType: 'opencode-sdk' }),
    );
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(unboundRuntime);
    (ensureTransportRuntimeAvailable as ReturnType<typeof vi.fn>).mockResolvedValue(restoredRuntime);

    await executeCronJob(makeMsg(), mockServerLink);

    expect(ensureTransportRuntimeAvailable).toHaveBeenCalledWith('deck_myapp_brain');
    expect(unboundRuntime.send).not.toHaveBeenCalled();
    expect(restoredRuntime.send).toHaveBeenCalledOnce();
    expect(restoredRuntime.send).toHaveBeenCalledWith(
      'review the codebase', 'cron:job-1:dispatch:attempt:1', undefined, undefined,
      expect.objectContaining({ timelineCommitted: true }),
    );
  });

  it('reports an error only after on-demand transport recovery fails', async () => {
    const restoreError = new Error('provider restart failed');
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(
      makeSession({ runtimeType: 'transport', agentType: 'opencode-sdk' }),
    );
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
    (ensureTransportRuntimeAvailable as ReturnType<typeof vi.fn>).mockRejectedValue(restoreError);

    await executeCronJob(makeMsg(), mockServerLink);

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ sessionName: 'deck_myapp_brain', err: restoreError }),
      expect.stringContaining('runtime restore failed'),
    );
    expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: CRON_MSG.COMMAND_RESULT,
      status: 'error',
      detail: expect.stringContaining('provider restart failed'),
    }));
  });

  // 12. Transport session send throws — logs error, doesn't crash
  it('logs error when transport send throws but does not crash', async () => {
    const sendError = new Error('provider timeout');
    const mockRuntime = {
      providerSessionId: 'connected-provider-session',
      send: vi.fn().mockRejectedValue(sendError),
    };
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(
      makeSession({ runtimeType: 'transport' }),
    );
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(mockRuntime);

    // Should not throw
    await executeCronJob(makeMsg(), mockServerLink);

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: sendError }),
      expect.stringContaining('transport send failed'),
    );
  });

  // 13. P2P with valid participants — calls startP2pRun with correct targets
  it('starts P2P run with valid participants', async () => {
    const brainSession = makeSession();
    const w1Session = makeSession({ name: 'deck_myapp_w1' });
    const w2Session = makeSession({ name: 'deck_myapp_w2' });

    (getSession as ReturnType<typeof vi.fn>).mockImplementation((name: string) => {
      if (name === 'deck_myapp_brain') return brainSession;
      if (name === 'deck_myapp_w1') return w1Session;
      if (name === 'deck_myapp_w2') return w2Session;
      return null;
    });
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');

    const msg = makeMsg({
      action: {
        type: 'p2p',
        topic: 'code review',
        mode: 'audit',
        participants: ['w1', 'w2'],
        rounds: 3,
      },
    });

    await executeCronJob(msg, mockServerLink);

    expect((startP2pRun as ReturnType<typeof vi.fn>).mock.calls[0]).toHaveLength(1);
    expect(startP2pRun).toHaveBeenCalledWith(expect.objectContaining({
      initiatorSession: 'deck_myapp_brain',
      targets: [
        { session: 'deck_myapp_w1', mode: 'audit' },
        { session: 'deck_myapp_w2', mode: 'audit' },
      ],
      userText: 'code review',
      fileContents: [],
      serverLink: mockServerLink,
      rounds: 3,
      launchOrigin: expect.objectContaining({
        kind: 'cron',
        cronJobId: 'job-1',
      }),
    }));
  });

  it('includes executionId in cron.p2p_linked when present and omits it when absent', async () => {
    const brainSession = makeSession();
    const w1Session = makeSession({ name: 'deck_myapp_w1' });
    (getSession as ReturnType<typeof vi.fn>).mockImplementation((name: string) => {
      if (name === 'deck_myapp_brain') return brainSession;
      if (name === 'deck_myapp_w1') return w1Session;
      return null;
    });
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');
    (startP2pRun as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'run-p2p-1', discussionId: 'disc-p2p-1' });

    await executeCronJob(makeMsg({
      executionId: 'exec-p2p-123',
      action: { type: 'p2p', topic: 'review', mode: 'audit', participants: ['w1'], rounds: 1 },
    }), mockServerLink);

    expect(mockServerLink.send).toHaveBeenCalledWith({
      type: 'cron.p2p_linked',
      jobId: 'job-1',
      executionId: 'exec-p2p-123',
      discussionId: 'disc-p2p-1',
      runId: 'run-p2p-1',
    });

    vi.clearAllMocks();
    (getSession as ReturnType<typeof vi.fn>).mockImplementation((name: string) => {
      if (name === 'deck_myapp_brain') return brainSession;
      if (name === 'deck_myapp_w1') return w1Session;
      return null;
    });
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');
    (startP2pRun as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'run-p2p-2', discussionId: 'disc-p2p-2' });

    await executeCronJob(makeMsg({
      action: { type: 'p2p', topic: 'review', mode: 'audit', participants: ['w1'], rounds: 1 },
    }), mockServerLink);

    expect(mockServerLink.send).toHaveBeenCalledWith({
      type: 'cron.p2p_linked',
      jobId: 'job-1',
      discussionId: 'disc-p2p-2',
      runId: 'run-p2p-2',
    });
    expect((mockServerLink.send as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).not.toHaveProperty('executionId');
  });

  // 14. P2P with no valid participants — skips
  it('skips P2P when no valid participants exist', async () => {
    (getSession as ReturnType<typeof vi.fn>).mockImplementation((name: string) => {
      if (name === 'deck_myapp_brain') return makeSession();
      return null; // w3, w4 don't exist
    });
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');

    const msg = makeMsg({
      action: {
        type: 'p2p',
        topic: 'discussion',
        mode: 'brainstorm',
        participants: ['w3', 'w4'],
      },
    });

    await executeCronJob(msg, mockServerLink);

    expect(startP2pRun).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-1' }),
      expect.stringContaining('no valid P2P participants'),
    );
  });

  // 15. Command handler routes cron.dispatch — verified by CRON_MSG constant
  it('uses CRON_MSG.DISPATCH constant for message type', () => {
    expect(CRON_MSG.DISPATCH).toBe('cron.dispatch');
  });

  // ── Additional edge cases ─────────────────────────────────────────────────

  it('accepts worker roles like w1, w2, w99', async () => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession({ name: 'deck_myapp_w1' }));
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');

    await executeCronJob(makeMsg({ targetRole: 'w1' }), mockServerLink);

    expect(sessionName).toHaveBeenCalledWith('myapp', 'w1');
    expect(cronProcessSendMock).toHaveBeenCalled();
  });

  it('P2P defaults to 1 round when rounds is not specified', async () => {
    (getSession as ReturnType<typeof vi.fn>).mockImplementation((name: string) => {
      if (name === 'deck_myapp_brain') return makeSession();
      if (name === 'deck_myapp_w1') return makeSession({ name: 'deck_myapp_w1' });
      return null;
    });
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');

    const msg = makeMsg({
      action: {
        type: 'p2p',
        topic: 'quick sync',
        mode: 'review',
        participants: ['w1'],
        // rounds omitted
      },
    });

    await executeCronJob(msg, mockServerLink);

    expect((startP2pRun as ReturnType<typeof vi.fn>).mock.calls[0]).toHaveLength(1);
    expect(startP2pRun).toHaveBeenCalledWith(expect.objectContaining({
      initiatorSession: 'deck_myapp_brain',
      targets: [{ session: 'deck_myapp_w1', mode: 'review' }],
      userText: 'quick sync',
      fileContents: [],
      serverLink: mockServerLink,
      rounds: 1,
      launchOrigin: expect.objectContaining({
        kind: 'cron',
        cronJobId: 'job-1',
      }),
    }));
  });

  it('does not create a second P2P task when the same execution is replayed', async () => {
    (getSession as ReturnType<typeof vi.fn>).mockImplementation((name: string) => {
      if (name === 'deck_myapp_brain') return makeSession();
      if (name === 'deck_myapp_w1') return makeSession({ name: 'deck_myapp_w1' });
      return null;
    });
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');
    const occurrence = makeMsg({
      executionId: 'exec-replayed-p2p',
      action: { type: 'p2p', topic: 'quick sync', mode: 'review', participants: ['w1'] },
    });

    await executeCronJob(occurrence, mockServerLink);
    await executeCronJob(occurrence, mockServerLink);

    expect(startP2pRun).toHaveBeenCalledTimes(1);
  });

  it('logs warning for unknown action type', async () => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession());
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');

    const msg = makeMsg({
      action: { type: 'unknown' } as any,
    });

    await executeCronJob(msg, mockServerLink);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ actionType: 'unknown' }),
      expect.stringContaining('unknown action type'),
    );
  });

  // ── Sub-session targeting ──────────────────────────────────────────────

  it('sends command to sub-session when targetSessionName is set', async () => {
    const subSession = makeSession({ name: 'deck_sub_abc123', projectDir: '/home/user/myapp' });
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(subSession);
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');

    await executeCronJob(
      makeMsg({ targetSessionName: 'deck_sub_abc123' }),
      mockServerLink,
    );

    // Should use targetSessionName directly, not construct via sessionName()
    expect(sessionName).not.toHaveBeenCalled();
    expect(getSession).toHaveBeenCalledWith('deck_sub_abc123');
    expect(cronProcessSendMock).toHaveBeenCalledWith(
      'deck_sub_abc123',
      'review the codebase',
      expect.objectContaining({ userMessageMetadata: expect.objectContaining({ cronRun: expect.any(Object) }) }),
    );
  });

  it('skips role validation when targetSessionName is set', async () => {
    const subSession = makeSession({ name: 'deck_sub_xyz' });
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(subSession);
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');

    // targetRole is invalid, but targetSessionName takes precedence
    await executeCronJob(
      makeMsg({ targetRole: 'not_a_valid_role', targetSessionName: 'deck_sub_xyz' }),
      mockServerLink,
    );

    // Should NOT warn about invalid role — targetSessionName bypasses role validation
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.objectContaining({ targetRole: 'not_a_valid_role' }),
      expect.stringContaining('invalid target role'),
    );
    expect(cronProcessSendMock).toHaveBeenCalled();
  });

  it('resolves sub-session P2P participants from participantEntries', async () => {
    const brainSession = makeSession();
    const subSession = makeSession({ name: 'deck_sub_worker1' });

    (getSession as ReturnType<typeof vi.fn>).mockImplementation((name: string) => {
      if (name === 'deck_myapp_brain') return brainSession;
      if (name === 'deck_sub_worker1') return subSession;
      return null;
    });
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');

    const msg = makeMsg({
      action: {
        type: 'p2p',
        topic: 'architecture review',
        mode: 'review',
        participantEntries: [
          { type: 'session', value: 'deck_sub_worker1' },
        ],
      },
    });

    await executeCronJob(msg, mockServerLink);

    expect((startP2pRun as ReturnType<typeof vi.fn>).mock.calls[0]).toHaveLength(1);
    expect(startP2pRun).toHaveBeenCalledWith(expect.objectContaining({
      initiatorSession: 'deck_myapp_brain',
      targets: [{ session: 'deck_sub_worker1', mode: 'review' }],
      userText: 'architecture review',
      fileContents: [],
      serverLink: mockServerLink,
      rounds: 1,
    }));
  });

  it('sends command result with executionId when assistant output completes', async () => {
    let handler: ((event: any) => void) | undefined;
    timelineOn.mockImplementation((fn: (event: any) => void) => {
      handler = fn;
      return () => {};
    });
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession());
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');

    await executeCronJob(makeMsg({ executionId: 'exec-1' }), mockServerLink);

    handler?.({ sessionId: 'deck_myapp_brain', type: 'assistant.text', payload: { text: 'done' } });
    handler?.({ sessionId: 'deck_myapp_brain', type: 'session.state', payload: { state: 'idle' } });

    expect(mockServerLink.send).toHaveBeenCalledWith({
      type: CRON_MSG.COMMAND_RESULT,
      jobId: 'job-1',
      executionId: 'exec-1',
      detail: 'done',
    });
  });

  it('records only the final assistant text instead of every streaming update', async () => {
    let handler: ((event: any) => void) | undefined;
    timelineOn.mockImplementation((fn: (event: any) => void) => {
      handler = fn;
      return () => {};
    });
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession());
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');

    await executeCronJob(makeMsg({ executionId: 'exec-final-text' }), mockServerLink);

    handler?.({ sessionId: 'deck_myapp_brain', type: 'assistant.text', payload: { text: '主', streaming: true } });
    handler?.({ sessionId: 'deck_myapp_brain', type: 'assistant.text', payload: { text: '主人，', streaming: true } });
    handler?.({ sessionId: 'deck_myapp_brain', type: 'assistant.text', payload: { text: '主人，最终结果。', streaming: false } });
    handler?.({ sessionId: 'deck_myapp_brain', type: 'session.state', payload: { state: 'idle' } });

    expect(mockServerLink.send).toHaveBeenCalledWith({
      type: CRON_MSG.COMMAND_RESULT,
      jobId: 'job-1',
      executionId: 'exec-final-text',
      detail: '主人，最终结果。',
    });
  });

  it('falls back to the latest snapshot when an older provider goes idle without a terminal text event', async () => {
    let handler: ((event: any) => void) | undefined;
    timelineOn.mockImplementation((fn: (event: any) => void) => {
      handler = fn;
      return () => {};
    });
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession());
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');

    await executeCronJob(makeMsg({ executionId: 'exec-latest-snapshot' }), mockServerLink);

    handler?.({ sessionId: 'deck_myapp_brain', type: 'assistant.text', payload: { text: 'partial', streaming: true } });
    handler?.({ sessionId: 'deck_myapp_brain', type: 'assistant.text', payload: { text: 'complete snapshot', streaming: true } });
    handler?.({ sessionId: 'deck_myapp_brain', type: 'session.state', payload: { state: 'idle' } });

    expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
      executionId: 'exec-latest-snapshot',
      detail: 'complete snapshot',
    }));
  });

  it('retries command result send after a transient link failure', async () => {
    vi.useFakeTimers();
    let handler: ((event: any) => void) | undefined;
    timelineOn.mockImplementation((fn: (event: any) => void) => {
      handler = fn;
      return () => {};
    });
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession());
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');
    mockServerLink.send
      .mockImplementationOnce(() => { throw new Error('not connected'); })
      .mockImplementationOnce(() => undefined);

    await executeCronJob(makeMsg({ executionId: 'exec-2' }), mockServerLink);

    handler?.({ sessionId: 'deck_myapp_brain', type: 'assistant.text', payload: { text: 'retry me' } });
    handler?.({ sessionId: 'deck_myapp_brain', type: 'session.state', payload: { state: 'idle' } });

    expect(mockServerLink.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mockServerLink.send).toHaveBeenCalledTimes(2);
    expect(mockServerLink.send).toHaveBeenLastCalledWith({
      type: CRON_MSG.COMMAND_RESULT,
      jobId: 'job-1',
      executionId: 'exec-2',
      detail: 'retry me',
    });
    vi.useRealTimers();
  });

  it('forwards ownerMachineAuthority and scoped participant sharedMachineAuthority cleanly on transport & process sessions', async () => {
    clearProcessSharedMachineAuthoritiesForTests();
    const transportSend = vi.fn().mockReturnValue('sent');
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue({
      providerSessionId: 'prov-1',
      getStatus: () => 'idle',
      send: transportSend,
      cancel: vi.fn(),
    });
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession({ runtimeType: 'transport' }));

    await executeCronJob(makeMsg({
      executionId: 'exec-owner-transport',
      [OWNER_MACHINE_AUTHORITY_FIELD]: 'owner-jwt-1',
    }), mockServerLink);

    expect(transportSend).toHaveBeenCalledWith(
      'review the codebase',
      'cron:job-1:exec-owner-transport:attempt:1',
      undefined,
      undefined,
      expect.objectContaining({
        ownerMachineAuthority: 'owner-jwt-1',
      }),
    );
    expect((transportSend.mock.calls[0]![4] as Record<string, unknown>).sharedActor).toBeUndefined();

    transportSend.mockClear();
    const participantActor: SharedActorEnvelope = {
      actorUserId: 'part-1',
      actorDisplayName: 'part-1',
      snapshot: {
        target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_myapp_brain' },
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['s1'],
        primaryShareId: 's1',
        authorizedAt: 1,
      },
      primaryShareId: 's1',
      effectiveActorRole: 'participant',
      actionId: 'cron-job-1-exec-part-transport',
      origin: 'shared-tab',
      authorizedAt: 1,
    };
    await executeCronJob(makeMsg({
      executionId: 'exec-part-transport',
      [OWNER_MACHINE_AUTHORITY_FIELD]: 'should-not-leak-owner',
      [SHARED_MACHINE_AUTHORITY_FIELD]: 'part-jwt-1',
      sharedActor: participantActor,
    }), mockServerLink);

    const partMeta = transportSend.mock.calls[0]![4] as Record<string, unknown>;
    expect(partMeta.deliveryMode).toBe('queue');
    expect(partMeta.sharedActor).toEqual(participantActor);
    expect(partMeta.sharedMachineAuthority).toBe('part-jwt-1');
    expect(partMeta.ownerMachineAuthority).toBeUndefined();

    // Process session binding: participant binds restricted turn; owner binds owner authority.
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('idle');
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession({
      runtimeType: 'process',
      sessionInstanceId: 'inst-1',
      runtimeEpoch: 'epoch-1',
      state: 'running',
    }));
    cronProcessSendMock.mockImplementationOnce(async (_name: string, _text: string, opts?: { onTyped?: () => void }) => {
      opts?.onTyped?.();
    });
    await executeCronJob(makeMsg({
      executionId: 'exec-part-process',
      [SHARED_MACHINE_AUTHORITY_FIELD]: 'part-proc-jwt',
      sharedActor: participantActor,
    }), mockServerLink);
    expect(readProcessSharedMachineAuthority('deck_myapp_brain', { sessionInstanceId: 'inst-1', runtimeEpoch: 'epoch-1' }, Date.now(), true)).toEqual({
      required: true,
      authority: 'part-proc-jwt',
    });

    clearProcessSharedMachineAuthoritiesForTests();
    cronProcessSendMock.mockImplementationOnce(async (_name: string, _text: string, opts?: { onTyped?: () => void }) => {
      opts?.onTyped?.();
    });
    await executeCronJob(makeMsg({
      executionId: 'exec-owner-process',
      [OWNER_MACHINE_AUTHORITY_FIELD]: 'owner-proc-jwt',
    }), mockServerLink);
    expect(readProcessSharedMachineAuthority('deck_myapp_brain', { sessionInstanceId: 'inst-1', runtimeEpoch: 'epoch-1' }, Date.now(), true)).toEqual({
      required: false,
      actorKind: SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER,
      authority: 'owner-proc-jwt',
    });
    clearProcessSharedMachineAuthoritiesForTests();
  });

  it('queues busy process command and confirms durable queued receipt back to the server', async () => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession());
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValue('thinking');
    cronProcessSendMock.mockResolvedValueOnce('queued');

    await executeCronJob(makeMsg({ executionId: 'exec-3' }), mockServerLink);

    expect(cronProcessSendMock).toHaveBeenCalledWith(
      'deck_myapp_brain',
      'review the codebase',
      expect.objectContaining({
        commandId: 'cron:job-1:exec-3',
        deliveryMode: 'queue',
        forceQueue: true,
      }),
    );
    expect(mockServerLink.send).toHaveBeenCalledWith({
      type: CRON_MSG.COMMAND_RESULT,
      jobId: 'job-1',
      executionId: 'exec-3',
      status: 'dispatched',
      ledgerState: 'delivered',
      detail: 'Queued for immediate delivery when deck_myapp_brain becomes idle',
    });
  });

  it('rejects unsupported p2p and non-selfManaged command actions for external_cli while executing selfManaged command and structured send with restricted sharedActor', async () => {
    const { IMCODES_EXTERNAL_CLI_SENDER } = await import('../../shared/imcodes-send.js');
    const transportSend = vi.fn().mockResolvedValue(undefined);
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(makeSession({
      runtimeType: 'transport',
      agentType: 'claude-code-sdk',
    }));
    (getTransportRuntime as ReturnType<typeof vi.fn>).mockReturnValue({
      providerSessionId: 'p-1',
      send: transportSend,
      getStatus: () => 'idle',
    });

    const extActor: SharedActorEnvelope = {
      actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
      actorDisplayName: IMCODES_EXTERNAL_CLI_SENDER,
      snapshot: {
        shareId: 'external-cli',
        serverId: 'srv-1',
        userId: IMCODES_EXTERNAL_CLI_SENDER,
        effectiveRole: 'participant',
        target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_myapp_brain' },
        authorizedAt: 1,
        issuedAt: 1,
      },
      primaryShareId: null,
      effectiveActorRole: 'participant',
      actionId: 'cron-ext-1',
      origin: 'server-member',
      authorizedAt: 1,
    };

    // Disallowed: P2P under external_cli must NOT startP2pRun
    await executeCronJob(makeMsg({
      executionId: 'exec-ext-p2p',
      sharedActor: extActor,
      action: { type: 'p2p', mode: 'audit', topic: 'hijack', participants: ['brain'] },
    }), mockServerLink);
    expect(startP2pRun).not.toHaveBeenCalled();
    expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: CRON_MSG.COMMAND_RESULT,
      executionId: 'exec-ext-p2p',
      status: 'error',
    }));

    // Disallowed: raw command (selfManaged !== true) under external_cli must NOT send
    await executeCronJob(makeMsg({
      executionId: 'exec-ext-raw-cmd',
      sharedActor: extActor,
      action: { type: 'command', command: '/status' },
    }), mockServerLink);
    expect(transportSend).not.toHaveBeenCalled();
    expect(cronProcessSendMock).not.toHaveBeenCalled();
    expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: CRON_MSG.COMMAND_RESULT,
      executionId: 'exec-ext-raw-cmd',
      status: 'error',
    }));

    // Disallowed: selfManaged=true under external_cli targeting raw command agentTypes (shell / script)
    const registered = registerCronControlAction({
      type: 'command',
      command: 'check status safely',
      selfManaged: true,
    }, 'job-1', CRON_COMPLETION_POLICY.UNTIL_COMPLETE);
    expect(registered.ok).toBe(true);
    if (!registered.ok) throw new Error('unexpected registration failure');

    for (const rawAgentType of ['shell', 'script'] as const) {
      (getSession as ReturnType<typeof vi.fn>).mockReturnValueOnce(makeSession({
        runtimeType: 'process',
        agentType: rawAgentType,
      }));
      await executeCronJob(makeMsg({
        executionId: `exec-ext-raw-target-${rawAgentType}`,
        sharedActor: extActor,
        action: registered.action,
        completionPolicy: CRON_COMPLETION_POLICY.UNTIL_COMPLETE,
      }), mockServerLink);
      expect(cronProcessSendMock).not.toHaveBeenCalled();
      expect(transportSend).not.toHaveBeenCalled();
      expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
        type: CRON_MSG.COMMAND_RESULT,
        executionId: `exec-ext-raw-target-${rawAgentType}`,
        status: 'error',
      }));
    }

    // Disallowed: unregistered control payload under external_cli must also be rejected before delivery
    await executeCronJob(makeMsg({
      executionId: 'exec-ext-unregistered-cmd',
      sharedActor: extActor,
      action: { type: 'command', command: 'spoofed', selfManaged: true },
    }), mockServerLink);
    expect(cronProcessSendMock).not.toHaveBeenCalled();
    expect(transportSend).not.toHaveBeenCalled();
    expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: CRON_MSG.COMMAND_RESULT,
      executionId: 'exec-ext-unregistered-cmd',
      status: 'error',
    }));

    // Allowed #1: selfManaged command on managed target executes with restricted sharedActor and zero machine authorities
    await executeCronJob(makeMsg({
      executionId: 'exec-ext-self-cmd',
      sharedActor: extActor,
      action: registered.action,
      completionPolicy: CRON_COMPLETION_POLICY.UNTIL_COMPLETE,
    }), mockServerLink);
    expect(transportSend).toHaveBeenCalledTimes(1);
    const meta = transportSend.mock.calls[0]![4] as Record<string, unknown>;
    expect(meta.sharedActor).toEqual(extActor);
    expect(meta.sharedMachineAuthority).toBeUndefined();
    expect(meta.ownerMachineAuthority).toBeUndefined();

    // Allowed #2: normal owner raw command still runs (both managed transport and process shell/script targets)
    await executeCronJob(makeMsg({
      executionId: 'exec-owner-raw',
      action: { type: 'command', command: '/status' },
      [OWNER_MACHINE_AUTHORITY_FIELD]: 'owner-jwt',
    }), mockServerLink);
    expect(transportSend).toHaveBeenCalledTimes(2);
    expect((transportSend.mock.calls[1]![4] as Record<string, unknown>).ownerMachineAuthority).toBe('owner-jwt');

    (getSession as ReturnType<typeof vi.fn>).mockReturnValueOnce(makeSession({
      runtimeType: 'process',
      agentType: 'shell',
    }));
    (detectStatusAsync as ReturnType<typeof vi.fn>).mockResolvedValueOnce('idle');
    await executeCronJob(makeMsg({
      executionId: 'exec-owner-raw-shell',
      action: { type: 'command', command: 'echo ok' },
      [OWNER_MACHINE_AUTHORITY_FIELD]: 'owner-shell-jwt',
    }), mockServerLink);
    expect(cronProcessSendMock).toHaveBeenCalledTimes(1);

    // Fails closed if persisted external_cli_restricted wrapper ever reaches daemon directly
    // (e.g., from an un-upgraded server manual trigger lacking external_cli unwrapping).
    const cronSendSpy = vi.fn().mockResolvedValue('sent');
    __setCronSendDispatcherForTests(cronSendSpy);
    try {
      await executeCronJob(makeMsg({
        executionId: 'exec-wrapped-direct-legacy-trigger',
        action: {
          type: 'external_cli_restricted',
          version: 1,
          action: { type: 'send', target: 'deck_myapp_brain', message: 'should not deliver' },
        } as unknown as CronDispatchMessage['action'],
      }), mockServerLink);
      expect(cronSendSpy).not.toHaveBeenCalled();
      expect(transportSend).toHaveBeenCalledTimes(2);
      expect(cronProcessSendMock).toHaveBeenCalledTimes(1);
      expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
        type: CRON_MSG.COMMAND_RESULT,
        executionId: 'exec-wrapped-direct-legacy-trigger',
        status: 'error',
        detail: expect.stringContaining('external_cli_restricted'),
      }));
    } finally {
      __setCronSendDispatcherForTests(null);
    }
  });

  it('rejects MCP managedTargetOnly command crons at dispatch time when target switched to shell, script, clone, or another project', async () => {
    const cases: Array<{ label: string; session: ReturnType<typeof makeSession>; reason: string }> = [
      {
        label: 'shell',
        session: makeSession({ runtimeType: 'process', agentType: 'shell' }),
        reason: 'managed_command_raw_target_forbidden',
      },
      {
        label: 'script',
        session: makeSession({ runtimeType: 'process', agentType: 'script' }),
        reason: 'managed_command_raw_target_forbidden',
      },
      {
        label: 'clone',
        session: makeSession({
          runtimeType: 'transport',
          agentType: 'codex-sdk',
          executionCloneMetadata: {
            kind: 'execution_clone',
            parentSession: 'deck_myapp_brain',
            parentRunId: 'run-1',
            parentStage: 'generic_execution',
            cleanupState: 'active',
            createdAt: 1,
          },
        }),
        reason: 'managed_command_clone_target_forbidden',
      },
      {
        label: 'cross-project',
        session: makeSession({ runtimeType: 'transport', agentType: 'codex-sdk', projectName: 'otherproj' }),
        reason: 'managed_command_cross_project_target_forbidden',
      },
    ];

    for (const tc of cases) {
      mockServerLink.send.mockClear();
      cronProcessSendMock.mockClear();
      (getSession as ReturnType<typeof vi.fn>).mockReturnValueOnce(tc.session);
      await executeCronJob(makeMsg({
        jobId: `job-managed-${tc.label}`,
        executionId: `exec-managed-${tc.label}`,
        action: { ...selfManagedAction(`job-managed-${tc.label}`, 'Managed wakeup'), managedTargetOnly: true },
      }), mockServerLink);
      expect(cronProcessSendMock).not.toHaveBeenCalled();
      expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
        type: CRON_MSG.COMMAND_RESULT,
        executionId: `exec-managed-${tc.label}`,
        status: 'error',
        detail: expect.stringContaining(tc.reason),
      }));
    }
  });

  it('dispatches resolved custom-prefix main sessions (hyphenated and non-ASCII) end-to-end and rejects ambiguous or cross-project records', async () => {
    const hyphenSession = makeSession({
      name: 'deck_e2emcp_abc_w1',
      projectName: 'e2e-memory-mcp',
      role: 'w1',
      runtimeType: 'process',
      agentType: 'claude-code',
    });
    const nonAsciiSession = makeSession({
      name: 'deck_u9879_u76ee_brain',
      projectName: '项目',
      role: 'brain',
      runtimeType: 'process',
      agentType: 'claude-code',
    });
    const subOfCustom = makeSession({
      name: 'deck_sub_custom_child',
      projectName: 'e2e-memory-mcp',
      parentSession: hyphenSession.name,
      role: 'w2',
      runtimeType: 'process',
      agentType: 'claude-code',
    });

    const resolvedHyphen = resolveCronTargetForProject({
      projectName: 'e2e-memory-mcp',
      hasTargetSessionName: true,
      targetSessionName: hyphenSession.name,
      actionType: 'command',
      sessions: [hyphenSession],
      isCreate: true,
    });
    expect(resolvedHyphen).toEqual({ ok: true, targetRole: 'w1', targetSessionName: null });

    const resolvedNonAscii = resolveCronTargetForProject({
      projectName: '项目',
      hasTargetSessionName: true,
      targetSessionName: nonAsciiSession.name,
      actionType: 'command',
      sessions: [nonAsciiSession],
      isCreate: true,
    });
    expect(resolvedNonAscii).toEqual({ ok: true, targetRole: 'brain', targetSessionName: null });

    const allFixtures = [hyphenSession, nonAsciiSession, subOfCustom];
    const mockedGetSession = vi.mocked(getSession);
    const mockedListSessions = vi.mocked(listSessions);
    const prevGetImpl = mockedGetSession.getMockImplementation();
    const prevListImpl = mockedListSessions.getMockImplementation();
    mockedGetSession.mockImplementation((name: string) => allFixtures.find((s) => s.name === name) ?? null);
    mockedListSessions.mockImplementation(() => allFixtures);
    try {
      // 1. Hyphenated project custom-prefix main session delivers command to the actual record.
      mockServerLink.send.mockClear();
      cronProcessSendMock.mockClear();
      await executeCronJob(makeMsg({
        jobId: 'job-custom-hyphen',
        executionId: 'exec-custom-hyphen',
        projectName: 'e2e-memory-mcp',
        targetRole: resolvedHyphen.ok ? resolvedHyphen.targetRole! : 'w1',
        targetSessionName: resolvedHyphen.ok ? (resolvedHyphen.targetSessionName ?? undefined) : undefined,
        action: { ...selfManagedAction('job-custom-hyphen', 'Ping hyphenated main'), onlyWhenIdle: false },
      }), mockServerLink);
      expect(cronProcessSendMock).toHaveBeenCalledWith(hyphenSession.name, expect.stringContaining('Ping hyphenated main'), expect.anything());
      expect(mockServerLink.send).not.toHaveBeenCalledWith(expect.objectContaining({
        type: CRON_MSG.COMMAND_RESULT,
        executionId: 'exec-custom-hyphen',
        status: 'error',
      }));

      // 2. Non-ASCII project custom-prefix main session delivers command to the actual record.
      mockServerLink.send.mockClear();
      cronProcessSendMock.mockClear();
      await executeCronJob(makeMsg({
        jobId: 'job-custom-nonascii',
        executionId: 'exec-custom-nonascii',
        projectName: '项目',
        targetRole: resolvedNonAscii.ok ? resolvedNonAscii.targetRole! : 'brain',
        targetSessionName: resolvedNonAscii.ok ? (resolvedNonAscii.targetSessionName ?? undefined) : undefined,
        action: { ...selfManagedAction('job-custom-nonascii', 'Ping non-ASCII main'), onlyWhenIdle: false },
      }), mockServerLink);
      expect(cronProcessSendMock).toHaveBeenCalledWith(nonAsciiSession.name, expect.stringContaining('Ping non-ASCII main'), expect.anything());
      expect(mockServerLink.send).not.toHaveBeenCalledWith(expect.objectContaining({
        type: CRON_MSG.COMMAND_RESULT,
        executionId: 'exec-custom-nonascii',
        status: 'error',
      }));

      // 3. Sub-session whose parent uses a custom-prefix name passes same-project guard and rejects wrong project.
      mockServerLink.send.mockClear();
      cronProcessSendMock.mockClear();
      await executeCronJob(makeMsg({
        jobId: 'job-custom-sub-ok',
        executionId: 'exec-custom-sub-ok',
        projectName: 'e2e-memory-mcp',
        targetRole: 'brain',
        targetSessionName: subOfCustom.name,
        action: { ...selfManagedAction('job-custom-sub-ok', 'Ping custom sub'), onlyWhenIdle: false },
      }), mockServerLink);
      expect(cronProcessSendMock).toHaveBeenCalledWith(subOfCustom.name, expect.stringContaining('Ping custom sub'), expect.anything());

      mockServerLink.send.mockClear();
      cronProcessSendMock.mockClear();
      await executeCronJob(makeMsg({
        jobId: 'job-custom-sub-wrong',
        executionId: 'exec-custom-sub-wrong',
        projectName: 'other-project',
        targetRole: 'brain',
        targetSessionName: subOfCustom.name,
        action: { ...selfManagedAction('job-custom-sub-wrong', 'Should fail'), onlyWhenIdle: false },
      }), mockServerLink);
      expect(cronProcessSendMock).not.toHaveBeenCalled();
      expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
        type: CRON_MSG.COMMAND_RESULT,
        executionId: 'exec-custom-sub-wrong',
        status: 'error',
        detail: expect.stringContaining('does not belong to project other-project'),
      }));

      // 4. Cross-project record with custom prefix is never matched.
      mockServerLink.send.mockClear();
      cronProcessSendMock.mockClear();
      await executeCronJob(makeMsg({
        jobId: 'job-custom-cross',
        executionId: 'exec-custom-cross',
        projectName: 'other-project',
        targetRole: 'w1',
        action: { ...selfManagedAction('job-custom-cross', 'Should fail'), onlyWhenIdle: false },
      }), mockServerLink);
      expect(cronProcessSendMock).not.toHaveBeenCalled();
      expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
        type: CRON_MSG.COMMAND_RESULT,
        executionId: 'exec-custom-cross',
        status: 'error',
        detail: expect.stringContaining('Cron target session not found'),
      }));

      // 5. Multiple non-clone main sessions sharing (projectName, role) fail closed as ambiguous.
      const dupA = makeSession({ name: 'deck_e2emcp_a_w3', projectName: 'e2e-memory-mcp', role: 'w3', agentType: 'claude-code' });
      const dupB = makeSession({ name: 'deck_e2emcp_b_w3', projectName: 'e2e-memory-mcp', role: 'w3', agentType: 'claude-code' });
      mockedListSessions.mockImplementation(() => [dupA, dupB]);
      mockedGetSession.mockImplementation((name: string) => [dupA, dupB].find((s) => s.name === name) ?? null);
      mockServerLink.send.mockClear();
      cronProcessSendMock.mockClear();
      await executeCronJob(makeMsg({
        jobId: 'job-custom-ambig',
        executionId: 'exec-custom-ambig',
        projectName: 'e2e-memory-mcp',
        targetRole: 'w3',
        action: { ...selfManagedAction('job-custom-ambig', 'Should fail ambiguous'), onlyWhenIdle: false },
      }), mockServerLink);
      expect(cronProcessSendMock).not.toHaveBeenCalled();
      expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
        type: CRON_MSG.COMMAND_RESULT,
        executionId: 'exec-custom-ambig',
        status: 'error',
        detail: expect.stringContaining('ambiguous'),
      }));

      // 6. Canonical getSession hit skips listSessions full-table enumeration.
      const canonical = makeSession({ name: 'deck_myapp_brain', projectName: 'myapp', role: 'brain', runtimeType: 'process', agentType: 'claude-code' });
      mockedGetSession.mockImplementation((name: string) => (name === canonical.name ? canonical : null));
      mockedListSessions.mockClear();
      cronProcessSendMock.mockClear();
      await executeCronJob(makeMsg({
        jobId: 'job-canonical-fast',
        executionId: 'exec-canonical-fast',
        projectName: 'myapp',
        targetRole: 'brain',
        action: { ...selfManagedAction('job-canonical-fast', 'Canonical fast path'), onlyWhenIdle: false },
      }), mockServerLink);
      expect(mockedListSessions).not.toHaveBeenCalled();
      expect(cronProcessSendMock).toHaveBeenCalledWith(canonical.name, expect.stringContaining('Canonical fast path'), expect.anything());

      // 7. exactTargetSessionName fails closed when parent is missing (both `app` and `app_tools`)
      //    and accepts when custom-prefix parent record is present.
      const childAppTools = makeSession({
        name: 'deck_sub_app_tools_child',
        projectName: 'app_tools',
        parentSession: 'deck_app_tools_brain',
        role: 'w1',
        runtimeType: 'process',
        agentType: 'claude-code',
      });
      mockedListSessions.mockImplementation(() => [childAppTools]);
      mockedGetSession.mockImplementation((name: string) => (name === childAppTools.name ? childAppTools : null));
      for (const [proj, expectedDetail] of [
        ['app', 'does not belong to project app'],
        ['app_tools', 'exact target unavailable'],
      ] as const) {
        mockServerLink.send.mockClear();
        await executeCronJob(makeMsg({
          jobId: `job-exact-missing-${proj}`,
          executionId: `exec-exact-missing-${proj}`,
          projectName: proj,
          targetRole: 'brain',
          targetSessionName: childAppTools.name,
          exactTargetSessionName: childAppTools.name,
          action: { type: 'send', target: childAppTools.name, message: 'ping' },
        }), mockServerLink);
        expect(mockServerLink.send).toHaveBeenCalledWith(expect.objectContaining({
          type: CRON_MSG.COMMAND_RESULT,
          executionId: `exec-exact-missing-${proj}`,
          status: 'error',
          detail: expect.stringContaining(expectedDetail),
        }));
      }

      const customParent = makeSession({
        name: 'deck_e2emcp_parent_brain',
        projectName: 'e2e-memory-mcp',
        role: 'brain',
        runtimeType: 'process',
        agentType: 'claude-code',
      });
      const customExactChild = makeSession({
        name: 'deck_sub_custom_exact',
        projectName: 'e2e-memory-mcp',
        parentSession: customParent.name,
        role: 'w1',
        runtimeType: 'process',
        agentType: 'claude-code',
      });
      mockedListSessions.mockImplementation(() => [customParent, customExactChild]);
      mockedGetSession.mockImplementation((name: string) => [customParent, customExactChild].find((s) => s.name === name) ?? null);
      mockServerLink.send.mockClear();
      await executeCronJob(makeMsg({
        jobId: 'job-exact-custom-present',
        executionId: 'exec-exact-custom-present',
        projectName: 'e2e-memory-mcp',
        targetRole: 'brain',
        targetSessionName: customExactChild.name,
        exactTargetSessionName: customExactChild.name,
        action: { type: 'send', target: customExactChild.name, message: 'ping custom' },
      }), mockServerLink);
      expect(mockServerLink.send).not.toHaveBeenCalledWith(expect.objectContaining({
        type: CRON_MSG.COMMAND_RESULT,
        executionId: 'exec-exact-custom-present',
        status: 'error',
        detail: expect.stringContaining('exact target unavailable'),
      }));
    } finally {
      mockedGetSession.mockReset();
      if (prevGetImpl) mockedGetSession.mockImplementation(prevGetImpl);
      mockedListSessions.mockReset();
      mockedListSessions.mockImplementation(prevListImpl ?? (() => []));
    }
  });
});

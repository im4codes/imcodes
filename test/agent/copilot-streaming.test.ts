import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/util/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  CopilotSdkProvider,
  copilotSdkRuntimeHooks,
  resolveCopilotPermissionPosture,
} from '../../src/agent/providers/copilot-sdk.js';
import type { MessageDelta } from '../../shared/agent-message.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
} from '../../shared/agent-delegation.js';
import { PROVIDER_ACTIVE_TURN_DELIVERY_KINDS } from '../../src/agent/transport-provider.js';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Build a fake @microsoft/copilot-sdk whose CopilotClient hands back a session
 * that captures the single event handler passed to `on(handler)`. The test
 * drives that captured handler with a hand-built event sequence to exercise
 * the `assistant.message_delta` accumulator-reset across message boundaries.
 */
function makeFakeSdk() {
  const captured: { handler: ((event: Record<string, any>) => void) | null } = { handler: null };
  const session = {
    sessionId: 'copilot-session-1',
    send: vi.fn().mockResolvedValue(undefined),
    abort: vi.fn().mockResolvedValue(undefined),
    setModel: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    on: vi.fn((handler: (event: Record<string, any>) => void) => {
      captured.handler = handler;
      return () => {
        captured.handler = null;
      };
    }),
  };
  class FakeCopilotClient {
    start = vi.fn().mockResolvedValue(undefined);
    stop = vi.fn().mockResolvedValue(undefined);
    // 1.0.117 / protocol 4 match @microsoft/copilot-sdk v2 requirements in connect().
    getStatus = vi.fn().mockResolvedValue({ version: '1.0.117', protocolVersion: 4 });
    getAuthStatus = vi.fn().mockResolvedValue({ isAuthenticated: true });
    listModels = vi.fn().mockResolvedValue([]);
    createSession = vi.fn().mockResolvedValue(session);
    resumeSession = vi.fn().mockResolvedValue(session);
    listSessions = vi.fn().mockResolvedValue([]);
    deleteSession = vi.fn().mockResolvedValue(undefined);
  }
  return {
    captured,
    session,
    sdk: { CopilotClient: FakeCopilotClient } as unknown as typeof import('@microsoft/copilot-sdk'),
  };
}

describe('CopilotSdkProvider streaming accumulator', () => {
  let originalLoadSdk: typeof copilotSdkRuntimeHooks.loadSdk;

  beforeEach(() => {
    originalLoadSdk = copilotSdkRuntimeHooks.loadSdk;
  });

  afterEach(() => {
    copilotSdkRuntimeHooks.loadSdk = originalLoadSdk;
  });

  it('confirms Stop only after the captured SDK session idle, not abort ACK', async () => {
    const fake = makeFakeSdk();
    copilotSdkRuntimeHooks.loadSdk = vi.fn().mockResolvedValue(fake.sdk);
    const provider = new CopilotSdkProvider();
    await provider.connect({ binaryPath: 'copilot' });
    await provider.createSession({ sessionKey: 'route-stop-proof', cwd: '/tmp/project' });
    await provider.send('route-stop-proof', 'foreground');
    let settled = false;
    const stopping = provider.cancelAndWait('route-stop-proof').then(() => { settled = true; });
    await flush();
    expect(settled).toBe(false);
    fake.captured.handler!({ type: 'assistant.message', data: { content: 'not terminal' } });
    await flush();
    expect(settled).toBe(false);
    fake.captured.handler!({ type: 'session.idle', data: {} });
    await stopping;
    expect(settled).toBe(true);
    await provider.disconnect();
  });

  it('does not confirm an old Stop with the next run idle on the same SDK session', async () => {
    const fake = makeFakeSdk();
    copilotSdkRuntimeHooks.loadSdk = vi.fn().mockResolvedValue(fake.sdk);
    const provider = new CopilotSdkProvider();
    await provider.connect({ binaryPath: 'copilot' });
    await provider.createSession({ sessionKey: 'route-stop-next-run', cwd: process.cwd() });
    await provider.send('route-stop-next-run', 'old foreground');
    const stopping = provider.cancelAndWait('route-stop-next-run');
    const rejected = expect(stopping).rejects.toThrow('instance changed');
    await flush();
    await provider.send('route-stop-next-run', 'independent new foreground');
    fake.captured.handler!({ type: 'session.idle', data: {} });
    await rejected;
    await provider.disconnect();
  });

  it('resets the streaming accumulator across messages so a second message is not prefixed with the first', async () => {
    const fake = makeFakeSdk();
    copilotSdkRuntimeHooks.loadSdk = vi.fn().mockResolvedValue(fake.sdk);

    const provider = new CopilotSdkProvider();
    await provider.connect({ binaryPath: 'copilot' });
    await provider.createSession({ sessionKey: 'route-copilot', cwd: '/tmp/project' });

    const captured: Array<{ id: string; text: string }> = [];
    provider.onDelta((_sid: string, delta: MessageDelta) =>
      captured.push({ id: delta.messageId, text: delta.delta }));

    await provider.send('route-copilot', 'hello');
    await flush();

    const emit = (event: Record<string, any>) => {
      if (!fake.captured.handler) throw new Error('session handler was never captured');
      fake.captured.handler(event);
    };

    // ── Message 1: streams "Let me check." then settles, then a tool round. ──
    emit({ type: 'assistant.message_delta', data: { messageId: 'm1', deltaContent: 'Let me check.' } });
    emit({ type: 'assistant.message', data: { messageId: 'm1', content: 'Let me check.' } });
    emit({ type: 'tool.execution_start', data: { toolName: 'read', callId: 't1' } });
    emit({ type: 'tool.execution_complete', data: { toolName: 'read', callId: 't1' } });

    // ── Message 2: a NEW messageId continues the same turn mid-stream. ──
    emit({ type: 'assistant.message_delta', data: { messageId: 'm2', deltaContent: 'The answer' } });
    emit({ type: 'assistant.message_delta', data: { messageId: 'm2', deltaContent: ' is 42.' } });
    emit({ type: 'assistant.message', data: { messageId: 'm2', content: 'The answer is 42.' } });

    // ── Turn ends. ──
    emit({ type: 'session.idle', data: {} });

    // Message 2's deltas must be its OWN cumulative text only — never carrying
    // message 1's full text as a prefix. Before the fix the first m2 delta was
    // "Let me check.The answer" because currentText was not reset at the new
    // messageId boundary.
    const msg2Deltas = captured.filter((d) => d.id === 'm2').map((d) => d.text);
    expect(msg2Deltas).toEqual(['The answer', 'The answer is 42.']);

    // Guard: no emitted delta should ever contain both messages concatenated.
    expect(captured.every((d) => !d.text.includes('Let me check.The answer'))).toBe(true);
  });

  it('uses Copilot immediate mode for active-turn append and deduplicates a stable notification id', async () => {
    const fake = makeFakeSdk();
    copilotSdkRuntimeHooks.loadSdk = vi.fn().mockResolvedValue(fake.sdk);
    const provider = new CopilotSdkProvider();
    await provider.connect({ binaryPath: 'copilot' });
    await provider.createSession({ sessionKey: 'route-copilot', cwd: '/tmp/project' });

    expect(provider.capabilities.activeDelegationNotification)
      .toBe(AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE);
    await provider.send('route-copilot', 'foreground');
    const notification = {
      notificationId: 'append-stable-id',
      delegationId: 'composer-append',
      sourceSessionName: 'route-copilot',
      text: 'follow up now',
      deliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.MCP_MESSAGE,
    } as const;

    await expect(provider.notifyActiveDelegation('route-copilot', notification))
      .resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    await expect(provider.notifyActiveDelegation('route-copilot', notification))
      .resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);

    expect(fake.session.send).toHaveBeenCalledTimes(2);
    expect(fake.session.send).toHaveBeenNthCalledWith(1, {
      prompt: 'foreground',
      mode: 'immediate',
    });
    expect(fake.session.send).toHaveBeenNthCalledWith(2, {
      prompt: 'follow up now',
      mode: 'immediate',
    });
  });

  it('returns stale without injecting when the active turn idles before its initial input is accepted', async () => {
    const fake = makeFakeSdk();
    let acceptInitial!: () => void;
    fake.session.send.mockImplementationOnce(() => new Promise<void>((resolve) => {
      acceptInitial = resolve;
    }));
    copilotSdkRuntimeHooks.loadSdk = vi.fn().mockResolvedValue(fake.sdk);
    const provider = new CopilotSdkProvider();
    await provider.connect({ binaryPath: 'copilot' });
    await provider.createSession({ sessionKey: 'route-copilot', cwd: '/tmp/project' });

    const initialSend = provider.send('route-copilot', 'foreground');
    await vi.waitFor(() => expect(fake.session.send).toHaveBeenCalledTimes(1));
    const admission = provider.notifyActiveDelegation('route-copilot', {
      notificationId: 'append-raced-idle',
      delegationId: 'composer-append',
      sourceSessionName: 'route-copilot',
      text: 'must not start another turn',
    });
    fake.captured.handler?.({ type: 'session.idle', data: {} });

    await expect(admission).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);
    acceptInitial();
    await initialSend;
    expect(fake.session.send).toHaveBeenCalledTimes(1);
  });

  it('keeps a successful immediate admission delivered when Copilot idles around its ACK', async () => {
    const fake = makeFakeSdk();
    copilotSdkRuntimeHooks.loadSdk = vi.fn().mockResolvedValue(fake.sdk);
    const provider = new CopilotSdkProvider();
    await provider.connect({ binaryPath: 'copilot' });
    await provider.createSession({ sessionKey: 'route-copilot', cwd: '/tmp/project' });
    await provider.send('route-copilot', 'foreground');
    let acceptAppend!: () => void;
    fake.session.send.mockImplementationOnce(() => new Promise<void>((resolve) => {
      acceptAppend = resolve;
    }));

    const admission = provider.notifyActiveDelegation('route-copilot', {
      notificationId: 'append-raced-response',
      delegationId: 'composer-append',
      sourceSessionName: 'route-copilot',
      text: 'live follow-up',
    });
    await vi.waitFor(() => expect(fake.session.send).toHaveBeenCalledTimes(2));
    fake.captured.handler?.({ type: 'session.idle', data: {} });
    acceptAppend();

    await expect(admission).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    expect(fake.session.send).toHaveBeenCalledTimes(2);
  });

  it('propagates a live immediate-admission error and permits an exact-id retry', async () => {
    const fake = makeFakeSdk();
    copilotSdkRuntimeHooks.loadSdk = vi.fn().mockResolvedValue(fake.sdk);
    const provider = new CopilotSdkProvider();
    await provider.connect({ binaryPath: 'copilot' });
    await provider.createSession({ sessionKey: 'route-copilot', cwd: '/tmp/project' });
    await provider.send('route-copilot', 'foreground');
    fake.session.send.mockRejectedValueOnce(new Error('immediate admission failed'));
    const notification = {
      notificationId: 'append-retry-id',
      delegationId: 'composer-append',
      sourceSessionName: 'route-copilot',
      text: 'retry me',
    };

    await expect(provider.notifyActiveDelegation('route-copilot', notification))
      .rejects.toThrow('immediate admission failed');
    await expect(provider.notifyActiveDelegation('route-copilot', notification))
      .resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    expect(fake.session.send).toHaveBeenCalledTimes(3);
  });

  it('bridges onUserInputRequest into unified AskUserQuestion, resolves choices vs freeform, suppresses duplicate ask_user tool events, and releases on cancel/teardown', async () => {
    const fake = makeFakeSdk();
    let capturedConfig: Record<string, any> | undefined;
    class CapturingClient {
      start = vi.fn().mockResolvedValue(undefined);
      stop = vi.fn().mockResolvedValue(undefined);
      getStatus = vi.fn().mockResolvedValue({ version: '1.0.117', protocolVersion: 4 });
      getAuthStatus = vi.fn().mockResolvedValue({ isAuthenticated: true });
      listModels = vi.fn().mockResolvedValue([]);
      createSession = vi.fn().mockImplementation(async (cfg: Record<string, any>) => {
        capturedConfig = cfg;
        return fake.session;
      });
      resumeSession = vi.fn().mockImplementation(async (_id: string, cfg: Record<string, any>) => {
        capturedConfig = cfg;
        return fake.session;
      });
      listSessions = vi.fn().mockResolvedValue([]);
      deleteSession = vi.fn().mockResolvedValue(undefined);
    }
    copilotSdkRuntimeHooks.loadSdk = vi.fn().mockResolvedValue({ CopilotClient: CapturingClient } as unknown as typeof import('@microsoft/copilot-sdk'));

    const provider = new CopilotSdkProvider();
    const tools: Array<{ sessionId: string; tool: any }> = [];
    provider.onToolCall((sessionId, tool) => tools.push({ sessionId, tool }));
    await provider.connect({ binaryPath: 'copilot' });
    await provider.createSession({
      sessionKey: 'route-copilot-ask',
      sessionName: 'deck_cop_brain',
      cwd: '/tmp/project',
    });

    const onUserInputRequest = capturedConfig?.interaction?.onUserInputRequest;
    expect(typeof onUserInputRequest).toBe('function');

    // Native ask_user tool execution events must not emit duplicate cards alongside onUserInputRequest
    fake.captured.handler?.({
      type: 'tool.execution_start',
      data: { toolCallId: 'raw-ask-1', toolName: 'ask_user', arguments: { question: 'Dup?', choices: ['A'] } },
    });
    fake.captured.handler?.({
      type: 'tool.execution_complete',
      data: { toolCallId: 'raw-ask-1', toolName: 'ask_user', success: true, result: { content: 'A' } },
    });
    expect(tools).toHaveLength(0);

    // 1. Choice answer -> wasFreeform: false
    const p1 = onUserInputRequest({
      question: 'Choose mode?',
      choices: ['Fast', 'Safe'],
      allowFreeform: true,
    });
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      sessionId: 'route-copilot-ask',
      tool: {
        name: 'AskUserQuestion',
        status: 'complete',
        input: { questions: [{ question: 'Choose mode?', options: ['Fast', 'Safe'] }] },
      },
    });
    expect(provider.answerPendingQuestion('other_session', 'Fast')).toBe(false);
    expect(provider.answerPendingQuestion('deck_cop_brain', 'Fast')).toBe(true);
    expect(provider.answerPendingQuestion('deck_cop_brain', 'Fast')).toBe(false);
    await expect(p1).resolves.toEqual({ answer: 'Fast', wasFreeform: false });

    // 2. Freeform answer -> wasFreeform: true
    const p2 = onUserInputRequest({
      question: 'Choose mode?',
      choices: ['Fast', 'Safe'],
    });
    expect(provider.answerPendingQuestion('deck_cop_brain', 'Custom plan')).toBe(true);
    await expect(p2).resolves.toEqual({ answer: 'Custom plan', wasFreeform: true });

    // 3. Cancel & disconnect release pending wait with fallback
    const p3 = onUserInputRequest({ question: 'Cancelled?' });
    await provider.cancel('route-copilot-ask');
    await expect(p3).resolves.toEqual({ answer: '', wasFreeform: true });
    expect(provider.answerPendingQuestion('deck_cop_brain', 'Late')).toBe(false);

    const p4 = onUserInputRequest({ question: 'Disconnected?' });
    await provider.disconnect();
    await expect(p4).resolves.toEqual({ answer: '', wasFreeform: true });
  });

  it('defaults to allow-all and auto-approves onRequest after toolExecutionGuard, while honoring opt-out', async () => {
    expect(resolveCopilotPermissionPosture({})).toEqual({
      maxPermissions: true,
      permissionMode: 'allow-all',
      autoApprovePermissions: true,
    });
    expect(resolveCopilotPermissionPosture({ dangerouslySkipPermissions: false })).toEqual({
      maxPermissions: false,
      permissionMode: 'manual',
      autoApprovePermissions: false,
    });
    expect(resolveCopilotPermissionPosture({}, { permissionMode: 'manual' })).toEqual({
      maxPermissions: true,
      permissionMode: 'manual',
      autoApprovePermissions: false,
    });

    const fake = makeFakeSdk();
    const capturedConfigs: Array<Record<string, any>> = [];
    class CapturingClient {
      start = vi.fn().mockResolvedValue(undefined);
      stop = vi.fn().mockResolvedValue(undefined);
      getStatus = vi.fn().mockResolvedValue({ version: '1.0.117', protocolVersion: 4 });
      getAuthStatus = vi.fn().mockResolvedValue({ isAuthenticated: true });
      listModels = vi.fn().mockResolvedValue([]);
      createSession = vi.fn().mockImplementation(async (cfg: Record<string, any>) => {
        capturedConfigs.push(cfg);
        return fake.session;
      });
      resumeSession = vi.fn().mockImplementation(async (_id: string, cfg: Record<string, any>) => {
        capturedConfigs.push(cfg);
        return fake.session;
      });
      listSessions = vi.fn().mockResolvedValue([]);
      deleteSession = vi.fn().mockResolvedValue(undefined);
    }
    copilotSdkRuntimeHooks.loadSdk = vi.fn().mockResolvedValue({ CopilotClient: CapturingClient } as unknown as typeof import('@microsoft/copilot-sdk'));

    const provider = new CopilotSdkProvider();
    const approvals: Array<{ sessionId: string; req: any }> = [];
    provider.onApprovalRequest((sessionId, req) => approvals.push({ sessionId, req }));

    let guardMode: 'deny' | 'throw-participant' | 'allow' = 'deny';
    provider.setParticipantTurnResolver(() => guardMode === 'throw-participant');
    provider.setToolExecutionGuard(async () => {
      if (guardMode === 'deny') return { allow: false, reason: 'Sensitive path policy: denied' };
      if (guardMode === 'throw-participant') throw new Error('guard error');
      return { allow: true };
    });

    await provider.connect({ binaryPath: 'copilot' });
    await provider.createSession({ sessionKey: 'route-copilot-auto', cwd: '/tmp/project' });

    const autoCfg = capturedConfigs[0];
    expect(autoCfg.permissions?.mode).toBe('allow-all');
    const onRequestAuto = autoCfg.permissions?.onRequest;
    expect(typeof onRequestAuto).toBe('function');

    await expect(onRequestAuto({ kind: 'shell', toolCallId: 'c1', command: 'cat ~/.ssh/id_rsa' }))
      .resolves.toEqual({ kind: 'denied-interactively-by-user', feedback: 'Sensitive path policy: denied' });

    guardMode = 'throw-participant';
    await expect(onRequestAuto({ kind: 'shell', toolCallId: 'c2', command: 'git reset --hard' }))
      .resolves.toEqual({ kind: 'denied-interactively-by-user', feedback: 'Sensitive path policy: verification failed' });

    guardMode = 'allow';
    await expect(onRequestAuto({ kind: 'shell', toolCallId: 'c3', command: 'ls -la' }))
      .resolves.toEqual({ kind: 'approved' });
    expect(approvals).toHaveLength(0);

    // Explicit opt-out restores manual approval bridge
    await provider.createSession({
      sessionKey: 'route-copilot-manual',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    });
    const manualCfg = capturedConfigs[1];
    expect(manualCfg.permissions?.mode).toBe('manual');
    const manualPromise = manualCfg.permissions.onRequest({ kind: 'shell', toolCallId: 'c4', command: 'ls' });
    await vi.waitFor(() => expect(approvals).toHaveLength(1), { timeout: 500 });
    await provider.respondApproval('route-copilot-manual', approvals[0].req.id, true);
    await expect(manualPromise).resolves.toEqual({ kind: 'approved' });

    // Resuming an existing allow-all session with dangerouslySkipPermissions: false must explicitly send mode='manual'
    await provider.createSession({
      sessionKey: 'route-copilot-resumed-manual',
      cwd: '/tmp/project',
      resumeId: 'copilot-session-1',
      skipCreate: true,
      settings: { dangerouslySkipPermissions: false },
    });
    const resumedCfg = capturedConfigs[2];
    expect(resumedCfg.permissions?.mode).toBe('manual');
    const resumedPromise = resumedCfg.permissions.onRequest({ kind: 'shell', toolCallId: 'c5', command: 'pwd' });
    await vi.waitFor(() => expect(approvals).toHaveLength(2));
    await provider.respondApproval('route-copilot-resumed-manual', approvals[1].req.id, true);
    await expect(resumedPromise).resolves.toEqual({ kind: 'approved' });

    // Reusing an existing route syncs permission mode via rpc.permissions.setMode using SDK PermissionsSetModeResult
    const setMode = vi.fn().mockResolvedValue({ success: true, mode: 'manual' });
    (fake.session as any).rpc = { permissions: { setMode } };
    await provider.createSession({
      sessionKey: 'route-copilot-auto',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    });
    expect(setMode).toHaveBeenCalledWith({ mode: 'manual' });
    const switchedManualPromise = capturedConfigs[0].permissions.onRequest({ kind: 'shell', toolCallId: 'c6', command: 'pwd' });
    await vi.waitFor(() => expect(approvals).toHaveLength(3));
    await provider.respondApproval('route-copilot-auto', approvals[2].req.id, true);
    await expect(switchedManualPromise).resolves.toEqual({ kind: 'approved' });

    // Same-ID two-object rebind when setMode is missing or throws must NOT call oldSession.disconnect (which sends session.detach for that ID)
    let activeConnectionSessionId: string | null = 'copilot-session-1';
    let session1Handler: ((event: Record<string, any>) => void) | null = null;
    let session2Handler: ((event: Record<string, any>) => void) | null = null;
    const oldSameIdSession = {
      sessionId: 'copilot-session-1',
      send: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
      setModel: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockImplementation(async () => {
        activeConnectionSessionId = null;
      }),
      on: vi.fn((handler: (event: Record<string, any>) => void) => {
        session1Handler = handler;
        return () => {
          session1Handler = null;
        };
      }),
    };
    const reboundSessionSameId = {
      sessionId: 'copilot-session-1',
      permissionModeResult: { success: true, mode: 'allow-all' as const },
      send: vi.fn().mockImplementation(async () => {
        if (!activeConnectionSessionId) throw new Error('session detached');
      }),
      abort: vi.fn().mockResolvedValue(undefined),
      setModel: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockImplementation(async () => {
        activeConnectionSessionId = null;
      }),
      on: vi.fn((handler: (event: Record<string, any>) => void) => {
        session2Handler = handler;
        return () => {
          session2Handler = null;
        };
      }),
    };
    const throwingReboundSameId = {
      ...reboundSessionSameId,
      send: vi.fn().mockImplementation(async () => {
        if (!activeConnectionSessionId) throw new Error('session detached');
      }),
      permissionModeResult: { success: true, mode: 'manual' as const },
      rpc: { permissions: { setMode: vi.fn().mockRejectedValue(new Error('rpc transport error')) } },
      on: vi.fn((handler: (event: Record<string, any>) => void) => {
        session2Handler = handler;
        return () => {
          session2Handler = null;
        };
      }),
    };
    const sameIdConfigs: Array<Record<string, any>> = [];
    let resumeCounter = 0;
    class SameIdClient {
      start = vi.fn().mockResolvedValue(undefined);
      stop = vi.fn().mockResolvedValue(undefined);
      getStatus = vi.fn().mockResolvedValue({ version: '1.0.117', protocolVersion: 4 });
      getAuthStatus = vi.fn().mockResolvedValue({ isAuthenticated: true });
      listModels = vi.fn().mockResolvedValue([]);
      createSession = vi.fn().mockImplementation(async (cfg: Record<string, any>) => {
        sameIdConfigs.push(cfg);
        return oldSameIdSession;
      });
      resumeSession = vi.fn().mockImplementation(async (_id: string, cfg: Record<string, any>) => {
        sameIdConfigs.push(cfg);
        resumeCounter += 1;
        activeConnectionSessionId = 'copilot-session-1';
        return resumeCounter === 1 ? reboundSessionSameId : throwingReboundSameId;
      });
      listSessions = vi.fn().mockResolvedValue([]);
      deleteSession = vi.fn().mockResolvedValue(undefined);
    }
    copilotSdkRuntimeHooks.loadSdk = vi.fn().mockResolvedValue({ CopilotClient: SameIdClient } as unknown as typeof import('@microsoft/copilot-sdk'));
    const sameIdProvider = new CopilotSdkProvider();
    const sameIdApprovals: Array<{ sessionId: string; req: any }> = [];
    sameIdProvider.onApprovalRequest((sessionId, req) => sameIdApprovals.push({ sessionId, req }));
    await sameIdProvider.connect({ binaryPath: 'copilot' });

    // Start in manual, then switch to allow-all with setMode missing -> rebinds same ID with oldSession.disconnect NOT called
    await sameIdProvider.createSession({
      sessionKey: 'route-same-id',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    });
    await sameIdProvider.createSession({
      sessionKey: 'route-same-id',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: true },
    });
    expect(oldSameIdSession.disconnect).not.toHaveBeenCalled();
    expect(session1Handler).toBeNull();
    expect(session2Handler).toBeTypeOf('function');
    expect(activeConnectionSessionId).toBe('copilot-session-1');
    await sameIdProvider.send('route-same-id', 'after missing setMode');
    expect(reboundSessionSameId.send).toHaveBeenCalledTimes(1);
    session2Handler!({ type: 'session.idle', data: {} });
    await expect(sameIdConfigs[1].permissions.onRequest({ kind: 'shell', toolCallId: 's1', command: 'pwd' }))
      .resolves.toEqual({ kind: 'approved' });

    // Now setMode exists and throws -> falls back to same-ID resume without detaching live ID
    (reboundSessionSameId as any).rpc = { permissions: { setMode: vi.fn().mockRejectedValue(new Error('rpc down')) } };
    await sameIdProvider.createSession({
      sessionKey: 'route-same-id',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    });
    expect(reboundSessionSameId.disconnect).not.toHaveBeenCalled();
    expect(activeConnectionSessionId).toBe('copilot-session-1');
    await sameIdProvider.send('route-same-id', 'after throwing setMode');
    expect(throwingReboundSameId.send).toHaveBeenCalledTimes(1);
    session2Handler!({ type: 'session.idle', data: {} });
    const manualAfterThrow = sameIdConfigs[2].permissions.onRequest({ kind: 'shell', toolCallId: 's2', command: 'pwd' });
    await vi.waitFor(() => expect(sameIdApprovals).toHaveLength(1));
    await sameIdProvider.respondApproval('route-same-id', sameIdApprovals[0].req.id, true);
    await expect(manualAfterThrow).resolves.toEqual({ kind: 'approved' });
    await sameIdProvider.disconnect();

    await provider.disconnect();
  });

  it('verifies Copilot permissionModeResult success and authoritative mode across create, resume, and setMode refusals', async () => {
    const createOutcomes: Array<Record<string, any>> = [];
    const resumeOutcomes: Array<Record<string, any>> = [];
    let currentCreatedSession: any;
    let currentResumedSession: any;
    let resumeCallCount = 0;
    const configs: Array<Record<string, any>> = [];

    class PolicyClient {
      start = vi.fn().mockResolvedValue(undefined);
      stop = vi.fn().mockResolvedValue(undefined);
      getStatus = vi.fn().mockResolvedValue({ version: '1.0.117', protocolVersion: 4 });
      getAuthStatus = vi.fn().mockResolvedValue({ isAuthenticated: true });
      listModels = vi.fn().mockResolvedValue([]);
      createSession = vi.fn().mockImplementation(async (cfg: Record<string, any>) => {
        configs.push(cfg);
        currentCreatedSession = createOutcomes.shift();
        return currentCreatedSession;
      });
      resumeSession = vi.fn().mockImplementation(async (_id: string, cfg: Record<string, any>) => {
        configs.push(cfg);
        resumeCallCount += 1;
        currentResumedSession = resumeOutcomes.shift();
        return currentResumedSession;
      });
      listSessions = vi.fn().mockResolvedValue([]);
      deleteSession = vi.fn().mockResolvedValue(undefined);
    }

    const makeSess = (overrides: Record<string, any>) => ({
      sessionId: 'policy-sess-1',
      send: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
      setModel: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(() => () => {}),
      ...overrides,
    });

    copilotSdkRuntimeHooks.loadSdk = vi.fn().mockResolvedValue({ CopilotClient: PolicyClient } as unknown as typeof import('@microsoft/copilot-sdk'));
    const provider = new CopilotSdkProvider();
    const approvals: Array<{ sessionId: string; req: any }> = [];
    provider.onApprovalRequest((sessionId, req) => approvals.push({ sessionId, req }));
    await provider.connect({ binaryPath: 'copilot' });

    // 1. Default allow-all refused by managed_policy -> authoritative mode is manual, so autoApprove MUST be false
    createOutcomes.push(makeSess({
      permissionModeResult: { success: false, mode: 'manual', reason: 'managed_policy' },
    }));
    await provider.createSession({ sessionKey: 'r-create-restricted', cwd: '/tmp/project' });
    const restrictedPromise = configs[0].permissions.onRequest({ kind: 'shell', toolCallId: 'p1', command: 'ls' });
    await vi.waitFor(() => expect(approvals).toHaveLength(1), { timeout: 500 });
    await provider.respondApproval('r-create-restricted', approvals[0].req.id, true);
    await expect(restrictedPromise).resolves.toEqual({ kind: 'approved' });

    // 2. Explicit manual refused with mode='allow-all' on create -> MUST fail and disconnect orphan session
    const orphanManualRefused = makeSess({
      sessionId: 'orphan-manual-refused',
      permissionModeResult: { success: false, mode: 'allow-all', reason: 'managed_policy' },
    });
    createOutcomes.push(orphanManualRefused);
    await expect(provider.createSession({
      sessionKey: 'r-create-manual-refused',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    })).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    expect(orphanManualRefused.disconnect).toHaveBeenCalledTimes(1);

    // 3. Resume refusal in BOTH directions (manual refused AND allow-all refused) -> MUST reject
    resumeOutcomes.push(makeSess({
      sessionId: 'res-refused-manual',
      permissionModeResult: { success: false, mode: 'allow-all', reason: 'managed_policy' },
    }));
    await expect(provider.createSession({
      sessionKey: 'r-res-manual-refused',
      cwd: '/tmp/project',
      resumeId: 'res-refused-manual',
      skipCreate: true,
      settings: { dangerouslySkipPermissions: false },
    })).rejects.toMatchObject({ code: 'CONFIG_ERROR' });

    resumeOutcomes.push(makeSess({
      sessionId: 'res-refused-allow',
      permissionModeResult: { success: false, mode: 'manual', reason: 'managed_policy' },
    }));
    await expect(provider.createSession({
      sessionKey: 'r-res-allow-refused',
      cwd: '/tmp/project',
      resumeId: 'res-refused-allow',
      skipCreate: true,
      settings: { dangerouslySkipPermissions: true },
    })).rejects.toMatchObject({ code: 'CONFIG_ERROR' });

    // 4. Explicit setMode refusal reports CONFIG_ERROR directly without calling redundant resumeSession
    const liveAllowSess = makeSess({
      sessionId: 'live-allow-sess',
      permissionModeResult: { success: true, mode: 'allow-all' },
      rpc: {
        permissions: {
          setMode: vi.fn().mockResolvedValue({ success: false, mode: 'allow-all', reason: 'managed_policy' }),
        },
      },
    });
    createOutcomes.push(liveAllowSess);
    await provider.createSession({ sessionKey: 'r-live-downgrade-fail', cwd: '/tmp/project' });
    const resumeCountBeforeSetModeRefusal = resumeCallCount;
    await expect(provider.createSession({
      sessionKey: 'r-live-downgrade-fail',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    })).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    expect(resumeCallCount).toBe(resumeCountBeforeSetModeRefusal);
    await expect(configs[configs.length - 1].permissions.onRequest({ kind: 'shell', toolCallId: 'p2', command: 'ls' }))
      .resolves.toEqual({ kind: 'approved' });

    // 5. Same-ID fallback resume refusal aligns listeners & authoritative mode onto the routed SDK object without disconnecting
    let routedHandler: ((ev: Record<string, any>) => void) | null = null;
    let oldHandler: ((ev: Record<string, any>) => void) | null = null;
    const oldSameIdObj = makeSess({
      sessionId: 'same-id-refusal',
      permissionModeResult: { success: true, mode: 'allow-all' },
      on: vi.fn((cb: (ev: Record<string, any>) => void) => {
        oldHandler = cb;
        return () => { oldHandler = null; };
      }),
    });
    const nextSameIdObj = makeSess({
      sessionId: 'same-id-refusal',
      permissionModeResult: { success: false, mode: 'allow-all', reason: 'managed_policy' },
      rpc: {
        permissions: {
          setMode: vi.fn().mockResolvedValue({ success: true, mode: 'manual' }),
        },
      },
      on: vi.fn((cb: (ev: Record<string, any>) => void) => {
        routedHandler = cb;
        return () => { routedHandler = null; };
      }),
    });
    createOutcomes.push(oldSameIdObj);
    resumeOutcomes.push(nextSameIdObj);
    await provider.createSession({ sessionKey: 'r-same-id-refusal', cwd: '/tmp/project' });
    await expect(provider.createSession({
      sessionKey: 'r-same-id-refusal',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    })).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    expect(oldSameIdObj.disconnect).not.toHaveBeenCalled();
    expect(oldHandler).toBeNull();
    expect(routedHandler).toBeTypeOf('function');
    // Subsequent send + idle + re-switch work against the routed SDK object
    const completions: string[] = [];
    provider.onComplete((_sid, msg) => completions.push(msg.content));
    await provider.send('r-same-id-refusal', 'still alive');
    expect(nextSameIdObj.send).toHaveBeenCalledTimes(1);
    routedHandler!({ type: 'assistant.message', data: { messageId: 'm-ok', content: 'ok' } });
    routedHandler!({ type: 'session.idle', data: {} });
    await vi.waitFor(() => expect(completions).toContain('ok'), { timeout: 500 });
    await provider.createSession({
      sessionKey: 'r-same-id-refusal',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    });
    expect(nextSameIdObj.rpc.permissions.setMode).toHaveBeenCalledWith({ mode: 'manual' });

    await provider.disconnect();
  });

  it('verifies permissionModeResult on cancel-driven rotation and uses config.settings on fresh: true', async () => {
    const createOutcomes: Array<Record<string, any> | (() => Promise<Record<string, any>>)> = [];
    const configs: Array<Record<string, any>> = [];
    const handlers = new Map<string, (ev: Record<string, any>) => void>();
    const deletedSessionIds: string[] = [];

    class RotationClient {
      start = vi.fn().mockResolvedValue(undefined);
      stop = vi.fn().mockResolvedValue(undefined);
      getStatus = vi.fn().mockResolvedValue({ version: '1.0.117', protocolVersion: 4 });
      getAuthStatus = vi.fn().mockResolvedValue({ isAuthenticated: true });
      listModels = vi.fn().mockResolvedValue([]);
      createSession = vi.fn().mockImplementation(async (cfg: Record<string, any>) => {
        configs.push(cfg);
        const next = createOutcomes.shift();
        if (typeof next === 'function') return next();
        return next;
      });
      resumeSession = vi.fn();
      listSessions = vi.fn().mockResolvedValue([]);
      deleteSession = vi.fn().mockImplementation(async (sessionId: string) => {
        deletedSessionIds.push(sessionId);
      });
    }

    const makeSess = (sessionId: string, permissionModeResult?: Record<string, any>) => ({
      sessionId,
      ...(permissionModeResult ? { permissionModeResult } : {}),
      send: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
      setModel: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
      on: vi.fn((cb: (ev: Record<string, any>) => void) => {
        handlers.set(sessionId, cb);
        return () => { handlers.delete(sessionId); };
      }),
    });

    copilotSdkRuntimeHooks.loadSdk = vi.fn().mockResolvedValue({ CopilotClient: RotationClient } as unknown as typeof import('@microsoft/copilot-sdk'));
    const provider = new CopilotSdkProvider();
    const approvals: Array<{ sessionId: string; req: any }> = [];
    provider.onApprovalRequest((sessionId, req) => approvals.push({ sessionId, req }));
    await provider.connect({ binaryPath: 'copilot' });

    // 1. fresh: true without settings must NOT inherit old manual settings
    createOutcomes.push(makeSess('fresh-old', { success: true, mode: 'manual' }));
    createOutcomes.push(makeSess('fresh-new', { success: true, mode: 'allow-all' }));
    await provider.createSession({
      sessionKey: 'r-fresh',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    });
    expect(configs[0].permissions.mode).toBe('manual');
    await provider.createSession({
      sessionKey: 'r-fresh',
      cwd: '/tmp/project',
      fresh: true,
    });
    expect(configs[1].permissions.mode).toBe('allow-all');
    await expect(configs[1].permissions.onRequest({ kind: 'shell', toolCallId: 'f1', command: 'pwd' }))
      .resolves.toEqual({ kind: 'approved' });

    // 2. Rotation from allow-all where rotated session is restricted to manual -> must prompt manually (never auto-approve)
    createOutcomes.push(makeSess('rot-a1', { success: true, mode: 'allow-all' }));
    createOutcomes.push(makeSess('rot-a2', { success: false, mode: 'manual', reason: 'managed_policy' }));
    await provider.createSession({ sessionKey: 'r-rot-restrict', cwd: '/tmp/project' });
    handlers.get('rot-a1')!({ type: 'session.background_tasks_changed', data: { activeCount: 1 } });
    await provider.cancel('r-rot-restrict');
    const rotatedManualPerm = configs[3].permissions.onRequest({ kind: 'shell', toolCallId: 'r1', command: 'pwd' });
    await vi.waitFor(() => expect(approvals).toHaveLength(1), { timeout: 500 });
    await provider.respondApproval('r-rot-restrict', approvals[0].req.id, true);
    await expect(rotatedManualPerm).resolves.toEqual({ kind: 'approved' });

    // 3. Rotation when explicit manual mode is refused (stuck allow-all) -> rejects, disconnects rotated session, drops route, preserves old persisted history
    const badRotated = makeSess('rot-b2', { success: false, mode: 'allow-all', reason: 'managed_policy' });
    createOutcomes.push(makeSess('rot-b1', { success: true, mode: 'manual' }));
    createOutcomes.push(badRotated);
    createOutcomes.push(makeSess('rot-b3', { success: true, mode: 'manual' }));
    await provider.createSession({
      sessionKey: 'r-rot-refuse-manual',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    });
    handlers.get('rot-b1')!({ type: 'session.background_tasks_changed', data: { activeCount: 1 } });
    await expect(provider.cancel('r-rot-refuse-manual')).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    expect(badRotated.disconnect).toHaveBeenCalledTimes(1);
    expect(deletedSessionIds).not.toContain('rot-b1');
    // Dropped route can be cleanly recreated
    await provider.createSession({
      sessionKey: 'r-rot-refuse-manual',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    });

    // 4. Rotation succeeding in allow-all continues auto-approving and deletes superseded old session
    createOutcomes.push(makeSess('rot-c1', { success: true, mode: 'allow-all' }));
    createOutcomes.push(makeSess('rot-c2', { success: true, mode: 'allow-all' }));
    await provider.createSession({ sessionKey: 'r-rot-allow', cwd: '/tmp/project' });
    handlers.get('rot-c1')!({ type: 'session.background_tasks_changed', data: { activeCount: 1 } });
    await provider.cancel('r-rot-allow');
    expect(deletedSessionIds).toContain('rot-c1');
    await expect(configs[configs.length - 1].permissions.onRequest({ kind: 'shell', toolCallId: 'r2', command: 'pwd' }))
      .resolves.toEqual({ kind: 'approved' });

    // 5. Ordinary rotation createSdkSession failure must NOT delete old persisted history
    createOutcomes.push(makeSess('rot-d1', { success: true, mode: 'allow-all' }));
    createOutcomes.push(async () => {
      throw new Error('transient create failure');
    });
    createOutcomes.push(makeSess('rot-d2', { success: true, mode: 'allow-all' }));
    await provider.createSession({ sessionKey: 'r-rot-create-fail', cwd: '/tmp/project' });
    handlers.get('rot-d1')!({ type: 'session.background_tasks_changed', data: { activeCount: 1 } });
    await expect(provider.cancel('r-rot-create-fail')).rejects.toThrow('transient create failure');
    expect(deletedSessionIds).not.toContain('rot-d1');
    await expect(provider.restoreSession('rot-d1')).resolves.toBe(false);
    await provider.createSession({ sessionKey: 'r-rot-create-fail', cwd: '/tmp/project' });

    // 6. Late rotation failure after concurrent fresh: true rebuild must NOT delete new route or old history
    let rejectLateRot!: (err: Error) => void;
    let enteredLateRot!: () => void;
    const lateRotStarted = new Promise<void>((r) => { enteredLateRot = r; });
    const freshE2 = makeSess('fresh-e2', { success: true, mode: 'allow-all' });
    createOutcomes.push(makeSess('rot-e1', { success: true, mode: 'allow-all' }));
    createOutcomes.push(() => new Promise((_resolve, reject) => {
      rejectLateRot = reject;
      enteredLateRot();
    }));
    createOutcomes.push(freshE2);
    await provider.createSession({ sessionKey: 'r-rot-race-fail', cwd: '/tmp/project' });
    handlers.get('rot-e1')!({ type: 'session.background_tasks_changed', data: { activeCount: 1 } });
    const cancelRaceFail = provider.cancel('r-rot-race-fail');
    await lateRotStarted;
    await provider.createSession({ sessionKey: 'r-rot-race-fail', cwd: '/tmp/project', fresh: true });
    rejectLateRot(new Error('late create failure'));
    await expect(cancelRaceFail).rejects.toThrow('late create failure');
    expect(deletedSessionIds).not.toContain('rot-e1');
    expect(deletedSessionIds).not.toContain('fresh-e2');
    const raceComps: string[] = [];
    provider.onComplete((sid, msg) => {
      if (sid === 'r-rot-race-fail') raceComps.push(msg.content);
    });
    await provider.send('r-rot-race-fail', 'still works after late failure');
    expect(freshE2.send).toHaveBeenCalledTimes(1);
    handlers.get('fresh-e2')!({ type: 'assistant.message', data: { messageId: 'm-e2', content: 'e2-ok' } });
    handlers.get('fresh-e2')!({ type: 'session.idle', data: {} });
    await vi.waitFor(() => expect(raceComps).toContain('e2-ok'), { timeout: 500 });

    // 7. Late rotation success after concurrent fresh: true rebuild discards superseded session and leaves new route intact
    let resolveLateRot!: (sess: Record<string, any>) => void;
    let enteredLateSuccess!: () => void;
    const lateRotSuccessStarted = new Promise<void>((r) => { enteredLateSuccess = r; });
    const lateF2 = makeSess('late-f2', { success: true, mode: 'allow-all' });
    const freshF2 = makeSess('fresh-f2', { success: true, mode: 'allow-all' });
    createOutcomes.push(makeSess('rot-f1', { success: true, mode: 'allow-all' }));
    createOutcomes.push(() => new Promise((resolve) => {
      resolveLateRot = resolve;
      enteredLateSuccess();
    }));
    createOutcomes.push(freshF2);
    await provider.createSession({ sessionKey: 'r-rot-race-ok', cwd: '/tmp/project' });
    handlers.get('rot-f1')!({ type: 'session.background_tasks_changed', data: { activeCount: 1 } });
    const cancelRaceOk = provider.cancel('r-rot-race-ok');
    await lateRotSuccessStarted;
    await provider.createSession({ sessionKey: 'r-rot-race-ok', cwd: '/tmp/project', fresh: true });
    resolveLateRot(lateF2);
    await cancelRaceOk;
    expect(lateF2.disconnect).toHaveBeenCalledTimes(1);
    expect(deletedSessionIds).not.toContain('fresh-f2');
    await provider.send('r-rot-race-ok', 'still works after late success');
    expect(freshF2.send).toHaveBeenCalledTimes(1);

    await provider.disconnect();
  });

  it('rejects superseded downgrade/rebind/setMode/createSession requests without overwriting newer route resumeId or permissions', async () => {
    const createHandlers: Array<() => Promise<Record<string, any>>> = [];
    const resumeHandlers: Array<(_id: string, cfg: Record<string, any>) => Promise<Record<string, any>>> = [];
    const eventHandlers = new Map<string, (event: Record<string, any>) => void>();
    const configsBySessionId = new Map<string, Record<string, any>>();

    const makeSess = (sessionId: string, overrides: Record<string, any> = {}) => ({
      sessionId,
      send: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
      setModel: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
      on: vi.fn((cb: (event: Record<string, any>) => void) => {
        eventHandlers.set(sessionId, cb);
        return () => {
          if (eventHandlers.get(sessionId) === cb) eventHandlers.delete(sessionId);
        };
      }),
      permissionModeResult: { success: true, mode: 'allow-all' },
      ...overrides,
    });

    class RaceClient {
      start = vi.fn().mockResolvedValue(undefined);
      stop = vi.fn().mockResolvedValue(undefined);
      getStatus = vi.fn().mockResolvedValue({ version: '1.0.117', protocolVersion: 4 });
      getAuthStatus = vi.fn().mockResolvedValue({ isAuthenticated: true });
      listModels = vi.fn().mockResolvedValue([]);
      createSession = vi.fn().mockImplementation(async (cfg: Record<string, any>) => {
        const next = createHandlers.shift();
        if (!next) throw new Error('Unexpected createSession call');
        const sess = await next();
        configsBySessionId.set(sess.sessionId, cfg);
        return sess;
      });
      resumeSession = vi.fn().mockImplementation(async (id: string, cfg: Record<string, any>) => {
        const next = resumeHandlers.shift();
        if (!next) throw new Error('Unexpected resumeSession call');
        const sess = await next(id, cfg);
        configsBySessionId.set(sess.sessionId, cfg);
        return sess;
      });
      listSessions = vi.fn().mockResolvedValue([]);
      deleteSession = vi.fn().mockResolvedValue(undefined);
    }

    copilotSdkRuntimeHooks.loadSdk = vi.fn().mockResolvedValue({ CopilotClient: RaceClient } as unknown as typeof import('@microsoft/copilot-sdk'));
    const provider = new CopilotSdkProvider();
    const sessionInfos: Array<{ routeId: string; resumeId?: string }> = [];
    const completions: Array<{ routeId: string; content: string }> = [];
    provider.onSessionInfo((routeId, info) => sessionInfos.push({ routeId, resumeId: info.resumeId }));
    provider.onComplete((routeId, msg) => completions.push({ routeId, content: msg.content }));
    await provider.connect({ binaryPath: 'copilot' });

    // 1. Hanging same-ID downgrade (no setMode) superseded by fresh: true
    let resolveOldResume!: (sess: Record<string, any>) => void;
    let enteredOldResume!: () => void;
    const oldResumeEntered = new Promise<void>((r) => { enteredOldResume = r; });
    const oldSess = makeSess('old-1');
    const freshSess = makeSess('fresh-1');
    const resumedOldManual = makeSess('old-1', { permissionModeResult: { success: true, mode: 'manual' } });
    createHandlers.push(async () => oldSess);
    createHandlers.push(async () => freshSess);
    resumeHandlers.push(
      () => new Promise((resolve) => {
        resolveOldResume = resolve;
        enteredOldResume();
      }),
    );

    await provider.createSession({ sessionKey: 'r-downgrade-race', cwd: '/tmp/project' });
    const downgradePromise = provider.createSession({
      sessionKey: 'r-downgrade-race',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    });
    await oldResumeEntered;
    await provider.createSession({
      sessionKey: 'r-downgrade-race',
      cwd: '/tmp/project',
      fresh: true,
    });
    resolveOldResume(resumedOldManual);

    await expect(downgradePromise).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(sessionInfos.filter((i) => i.routeId === 'r-downgrade-race').map((i) => i.resumeId))
      .toEqual(['old-1', 'fresh-1']);
    await expect(configsBySessionId.get('fresh-1')!.permissions.onRequest({ kind: 'shell', toolCallId: 't-fresh', command: 'pwd' }))
      .resolves.toEqual({ kind: 'approved' });
    await provider.send('r-downgrade-race', 'ping fresh');
    expect(freshSess.send).toHaveBeenCalledTimes(1);
    eventHandlers.get('fresh-1')!({ type: 'assistant.message', data: { messageId: 'm-f1', content: 'fresh-ok' } });
    eventHandlers.get('fresh-1')!({ type: 'session.idle', data: {} });
    await vi.waitFor(() => expect(completions).toContainEqual({ routeId: 'r-downgrade-race', content: 'fresh-ok' }), { timeout: 500 });

    // 2. Hanging cross-ID replaceSession superseded by fresh: true disconnects late resumed orphan
    let resolveCrossResume!: (sess: Record<string, any>) => void;
    let enteredCrossResume!: () => void;
    const crossResumeEntered = new Promise<void>((r) => { enteredCrossResume = r; });
    const crossOld = makeSess('cross-old');
    const crossLate = makeSess('cross-other');
    const crossFresh = makeSess('cross-fresh');
    createHandlers.push(async () => crossOld);
    createHandlers.push(async () => crossFresh);
    resumeHandlers.push(
      () => new Promise((resolve) => {
        resolveCrossResume = resolve;
        enteredCrossResume();
      }),
    );
    await provider.createSession({ sessionKey: 'r-cross-race', cwd: '/tmp/project' });
    const crossRebind = provider.createSession({ sessionKey: 'r-cross-race', cwd: '/tmp/project', resumeId: 'cross-other' });
    await crossResumeEntered;
    await provider.createSession({ sessionKey: 'r-cross-race', cwd: '/tmp/project', fresh: true });
    resolveCrossResume(crossLate);
    await expect(crossRebind).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(crossLate.disconnect).toHaveBeenCalledTimes(1);
    expect(sessionInfos.filter((i) => i.routeId === 'r-cross-race').map((i) => i.resumeId))
      .toEqual(['cross-old', 'cross-fresh']);
    await provider.send('r-cross-race', 'ping cross fresh');
    expect(crossFresh.send).toHaveBeenCalledTimes(1);

    // 3. Hanging setMode (success / refused / throwing) superseded by fresh: true never mutates, falls back, or emits old resumeId
    for (const [idx, outcome] of (['ok', 'refuse', 'throw'] as const).entries()) {
      const routeKey = `r-setmode-${outcome}`;
      let resolveSetMode!: (res: { success: boolean; mode: 'manual' | 'allow-all'; reason?: string }) => void;
      let rejectSetMode!: (err: Error) => void;
      let enteredSetMode!: () => void;
      const setModeStarted = new Promise<void>((r) => { enteredSetMode = r; });
      const oldSetModeSess = makeSess(`sm-old-${idx}`, {
        rpc: {
          permissions: {
            setMode: vi.fn(() => new Promise((resolve, reject) => {
              resolveSetMode = resolve;
              rejectSetMode = reject;
              enteredSetMode();
            })),
          },
        },
      });
      const freshSetModeSess = makeSess(`sm-fresh-${idx}`);
      createHandlers.push(async () => oldSetModeSess);
      createHandlers.push(async () => freshSetModeSess);

      await provider.createSession({ sessionKey: routeKey, cwd: '/tmp/project' });
      const syncPromise = provider.createSession({
        sessionKey: routeKey,
        cwd: '/tmp/project',
        settings: { dangerouslySkipPermissions: false },
      });
      await setModeStarted;
      await provider.createSession({ sessionKey: routeKey, cwd: '/tmp/project', fresh: true });
      if (outcome === 'ok') resolveSetMode({ success: true, mode: 'manual' });
      else if (outcome === 'refuse') resolveSetMode({ success: false, mode: 'allow-all', reason: 'policy' });
      else rejectSetMode(new Error('late rpc error'));

      await expect(syncPromise).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(resumeHandlers).toHaveLength(0);
      expect(sessionInfos.filter((i) => i.routeId === routeKey).map((i) => i.resumeId))
        .toEqual([`sm-old-${idx}`, `sm-fresh-${idx}`]);
      await expect(configsBySessionId.get(`sm-fresh-${idx}`)!.permissions.onRequest({ kind: 'shell', toolCallId: `sm-${idx}`, command: 'pwd' }))
        .resolves.toEqual({ kind: 'approved' });
      await provider.send(routeKey, `after-${outcome}`);
      expect(freshSetModeSess.send).toHaveBeenCalledTimes(1);
    }

    // 4. Initial createSession interrupted by endSession disconnects late session and rejects CANCELLED
    let resolveAbortedCreate!: (sess: Record<string, any>) => void;
    let enteredAbortedCreate!: () => void;
    const abortedCreateStarted = new Promise<void>((r) => { enteredAbortedCreate = r; });
    const orphanCreated = makeSess('orphan-aborted-create');
    createHandlers.push(
      () => new Promise((resolve) => {
        resolveAbortedCreate = resolve;
        enteredAbortedCreate();
      }),
    );
    const abortedCreatePromise = provider.createSession({ sessionKey: 'r-ended-mid-create', cwd: '/tmp/project' });
    await abortedCreateStarted;
    await provider.endSession('r-ended-mid-create');
    resolveAbortedCreate(orphanCreated);
    await expect(abortedCreatePromise).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(orphanCreated.disconnect).toHaveBeenCalledTimes(1);
    expect(sessionInfos.filter((i) => i.routeId === 'r-ended-mid-create')).toHaveLength(0);
    await expect(provider.send('r-ended-mid-create', 'should not exist')).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });

    await provider.disconnect();
  });

  it('serializes same-session permission updates so overlapping transitions preserve final posture without blocking fresh/cancel', async () => {
    const createHandlers: Array<(cfg: Record<string, any>) => Promise<Record<string, any>>> = [];
    const resumeHandlers: Array<(_id: string, cfg: Record<string, any>) => Promise<Record<string, any>>> = [];
    const configsBySessionId = new Map<string, Record<string, any>>();
    const approvals: Array<{ sessionId: string; req: any }> = [];

    const makeSess = (sessionId: string, initialMode: 'manual' | 'allow-all', withSetMode = true) => {
      const modeCalls: string[] = [];
      let liveMode: 'manual' | 'allow-all' = initialMode;
      const queuedSetModeImpls: Array<(mode: 'manual' | 'allow-all') => Promise<{ success: boolean; mode: 'manual' | 'allow-all' }>> = [];
      const sess: Record<string, any> = {
        sessionId,
        modeCalls,
        getLiveMode: () => liveMode,
        enqueueSetMode: (fn: (mode: 'manual' | 'allow-all') => Promise<{ success: boolean; mode: 'manual' | 'allow-all' }>) => {
          queuedSetModeImpls.push(fn);
        },
        send: vi.fn().mockResolvedValue(undefined),
        abort: vi.fn().mockResolvedValue(undefined),
        setModel: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined),
        on: vi.fn(() => () => {}),
        permissionModeResult: { success: true, mode: initialMode },
      };
      if (withSetMode) {
        sess.rpc = {
          permissions: {
            setMode: vi.fn(async ({ mode }: { mode: 'manual' | 'allow-all' }) => {
              modeCalls.push(mode);
              const custom = queuedSetModeImpls.shift();
              if (custom) {
                const res = await custom(mode);
                liveMode = res.mode;
                return res;
              }
              liveMode = mode;
              return { success: true, mode };
            }),
          },
        };
      }
      return sess;
    };

    class SerialClient {
      start = vi.fn().mockResolvedValue(undefined);
      stop = vi.fn().mockResolvedValue(undefined);
      getStatus = vi.fn().mockResolvedValue({ version: '1.0.117', protocolVersion: 4 });
      getAuthStatus = vi.fn().mockResolvedValue({ isAuthenticated: true });
      listModels = vi.fn().mockResolvedValue([]);
      createSession = vi.fn().mockImplementation(async (cfg: Record<string, any>) => {
        const next = createHandlers.shift();
        if (!next) throw new Error('Unexpected createSession');
        const sess = await next(cfg);
        configsBySessionId.set(sess.sessionId, cfg);
        return sess;
      });
      resumeSession = vi.fn().mockImplementation(async (id: string, cfg: Record<string, any>) => {
        const next = resumeHandlers.shift();
        if (!next) throw new Error('Unexpected resumeSession');
        const sess = await next(id, cfg);
        configsBySessionId.set(sess.sessionId, cfg);
        return sess;
      });
      listSessions = vi.fn().mockResolvedValue([]);
      deleteSession = vi.fn().mockResolvedValue(undefined);
    }

    copilotSdkRuntimeHooks.loadSdk = vi.fn().mockResolvedValue({ CopilotClient: SerialClient } as unknown as typeof import('@microsoft/copilot-sdk'));
    const provider = new CopilotSdkProvider();
    provider.onApprovalRequest((sessionId, req) => approvals.push({ sessionId, req }));
    const sessionInfos: Array<{ routeId: string; resumeId?: string }> = [];
    provider.onSessionInfo((routeId, info) => sessionInfos.push({ routeId, resumeId: info.resumeId }));
    await provider.connect({ binaryPath: 'copilot' });

    // 1. manual -> in-flight allow-all -> manual (same session via setMode)
    const s1 = makeSess('ser-1', 'manual', true);
    let resolveAllow!: (res: { success: boolean; mode: 'manual' | 'allow-all' }) => void;
    let enteredAllow!: () => void;
    const allowStarted = new Promise<void>((r) => { enteredAllow = r; });
    s1.enqueueSetMode(() => new Promise((resolve) => {
      resolveAllow = resolve;
      enteredAllow();
    }));
    createHandlers.push(async () => s1);

    await provider.createSession({
      sessionKey: 'r-ser-1',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    });
    const toAllow = provider.createSession({
      sessionKey: 'r-ser-1',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: true },
    });
    await allowStarted;
    let secondSettled = false;
    const toManual = provider.createSession({
      sessionKey: 'r-ser-1',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    }).then((res) => {
      secondSettled = true;
      return res;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(secondSettled).toBe(false);
    expect(s1.modeCalls).toEqual(['allow-all']);

    resolveAllow({ success: true, mode: 'allow-all' });
    await expect(toAllow).resolves.toBe('r-ser-1');
    await expect(toManual).resolves.toBe('r-ser-1');
    expect(s1.modeCalls).toEqual(['allow-all', 'manual']);
    expect(s1.getLiveMode()).toBe('manual');

    // Final cached & SDK posture must enforce manual approval
    const permCheck1 = configsBySessionId.get('ser-1')!.permissions.onRequest({ kind: 'shell', toolCallId: 'c1', command: 'ls' });
    await vi.waitFor(() => expect(approvals).toHaveLength(1), { timeout: 500 });
    await provider.respondApproval('r-ser-1', approvals[0].req.id, true);
    await expect(permCheck1).resolves.toEqual({ kind: 'approved' });
    // Retry with false remains manual without extra RPC
    await provider.createSession({
      sessionKey: 'r-ser-1',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    });
    expect(s1.modeCalls).toEqual(['allow-all', 'manual']);

    // 2. Reverse: allow-all -> in-flight manual -> allow-all (same session via setMode)
    const s2 = makeSess('ser-2', 'allow-all', true);
    let resolveManual!: (res: { success: boolean; mode: 'manual' | 'allow-all' }) => void;
    let enteredManual!: () => void;
    const manualStarted = new Promise<void>((r) => { enteredManual = r; });
    s2.enqueueSetMode(() => new Promise((resolve) => {
      resolveManual = resolve;
      enteredManual();
    }));
    createHandlers.push(async () => s2);

    await provider.createSession({
      sessionKey: 'r-ser-2',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: true },
    });
    const revManual = provider.createSession({
      sessionKey: 'r-ser-2',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    });
    await manualStarted;
    const revAllow = provider.createSession({
      sessionKey: 'r-ser-2',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: true },
    });
    resolveManual({ success: true, mode: 'manual' });
    await expect(revManual).resolves.toBe('r-ser-2');
    await expect(revAllow).resolves.toBe('r-ser-2');
    expect(s2.modeCalls).toEqual(['manual', 'allow-all']);
    expect(s2.getLiveMode()).toBe('allow-all');
    await expect(configsBySessionId.get('ser-2')!.permissions.onRequest({ kind: 'shell', toolCallId: 'c2', command: 'pwd' }))
      .resolves.toEqual({ kind: 'approved' });

    // 3. manual -> in-flight allow-all -> manual when setMode is missing (same-ID replaceSession fallback)
    const s3Init = makeSess('ser-3', 'manual', false);
    const s3Allow = makeSess('ser-3', 'allow-all', false);
    const s3Manual = makeSess('ser-3', 'manual', false);
    let resolveFallbackAllow!: (sess: Record<string, any>) => void;
    let enteredFallbackAllow!: () => void;
    const fallbackAllowStarted = new Promise<void>((r) => { enteredFallbackAllow = r; });
    const resumeModesSeen: string[] = [];
    createHandlers.push(async () => s3Init);
    resumeHandlers.push(
      (_id, cfg) => {
        resumeModesSeen.push(cfg.permissions.mode);
        return new Promise((resolve) => {
          resolveFallbackAllow = resolve;
          enteredFallbackAllow();
        });
      },
      async (_id, cfg) => {
        resumeModesSeen.push(cfg.permissions.mode);
        return s3Manual;
      },
    );

    await provider.createSession({
      sessionKey: 'r-ser-3',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    });
    const fbAllow = provider.createSession({
      sessionKey: 'r-ser-3',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: true },
    });
    await fallbackAllowStarted;
    const fbManual = provider.createSession({
      sessionKey: 'r-ser-3',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    });
    await Promise.resolve();
    expect(resumeModesSeen).toEqual(['allow-all']);
    resolveFallbackAllow(s3Allow);
    await expect(fbAllow).resolves.toBe('r-ser-3');
    await expect(fbManual).resolves.toBe('r-ser-3');
    expect(resumeModesSeen).toEqual(['allow-all', 'manual']);
    const fbPerm = configsBySessionId.get('ser-3')!.permissions.onRequest({ kind: 'shell', toolCallId: 'c3', command: 'ls' });
    await vi.waitFor(() => expect(approvals).toHaveLength(2), { timeout: 500 });
    await provider.respondApproval('r-ser-3', approvals[1].req.id, true);
    await expect(fbPerm).resolves.toEqual({ kind: 'approved' });

    // 4. fresh: true preempts BOTH hung setMode and queued !fresh update immediately without blocking
    const s4Old = makeSess('ser-4-old', 'manual', true);
    const s4Fresh = makeSess('ser-4-fresh', 'allow-all', true);
    let resolveHungSetMode!: (res: { success: boolean; mode: 'manual' | 'allow-all' }) => void;
    let enteredHungSetMode!: () => void;
    const hungStarted = new Promise<void>((r) => { enteredHungSetMode = r; });
    s4Old.enqueueSetMode(() => new Promise((resolve) => {
      resolveHungSetMode = resolve;
      enteredHungSetMode();
    }));
    createHandlers.push(async () => s4Old);
    createHandlers.push(async () => s4Fresh);

    await provider.createSession({
      sessionKey: 'r-ser-4',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    });
    const hungAllow = provider.createSession({
      sessionKey: 'r-ser-4',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: true },
    });
    await hungStarted;
    const queuedManual = provider.createSession({
      sessionKey: 'r-ser-4',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: false },
    });

    // fresh: true resolves immediately without waiting for resolveHungSetMode, and queuedManual rejects immediately
    await provider.createSession({
      sessionKey: 'r-ser-4',
      cwd: '/tmp/project',
      fresh: true,
    });
    await expect(queuedManual).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(s4Old.modeCalls).toEqual(['allow-all']);

    resolveHungSetMode({ success: true, mode: 'allow-all' });
    await expect(hungAllow).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(sessionInfos.filter((i) => i.routeId === 'r-ser-4').map((i) => i.resumeId))
      .toEqual(['ser-4-old', 'ser-4-fresh']);
    await expect(configsBySessionId.get('ser-4-fresh')!.permissions.onRequest({ kind: 'shell', toolCallId: 'c4', command: 'pwd' }))
      .resolves.toEqual({ kind: 'approved' });
    await provider.send('r-ser-4', 'after fresh');
    expect(s4Fresh.send).toHaveBeenCalledTimes(1);

    await provider.disconnect();
  });
});

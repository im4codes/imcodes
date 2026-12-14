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
    await vi.waitFor(() => expect(approvals).toHaveLength(1));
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

    // Reusing an existing route syncs permission mode via rpc.permissions.setMode (and rebinds via resumeSession if missing)
    const setMode = vi.fn().mockResolvedValue({ applied: true, mode: 'manual' });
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

    // When setMode is unavailable, switching back to allow-all rebinds via resumeSession with mode='allow-all'
    delete (fake.session as any).rpc;
    await provider.createSession({
      sessionKey: 'route-copilot-auto',
      cwd: '/tmp/project',
      settings: { dangerouslySkipPermissions: true },
    });
    expect(capturedConfigs[3].permissions?.mode).toBe('allow-all');
    await expect(capturedConfigs[3].permissions.onRequest({ kind: 'shell', toolCallId: 'c7', command: 'pwd' }))
      .resolves.toEqual({ kind: 'approved' });

    await provider.disconnect();
  });
});

import { describe, expect, it, vi } from 'vitest';
import { CODEBUDDY_CN_PROFILE } from '../../src/agent/providers/codebuddy.js';
import { KimiSdkProvider } from '../../src/agent/providers/kimi-sdk.js';
import { ClaudeCodeSdkProvider } from '../../src/agent/providers/claude-code-sdk.js';
import { ClaudeCodeCliSdkProvider } from '../../src/agent/providers/claude-code-cli-sdk.js';
import { CodexSdkProvider } from '../../src/agent/providers/codex-sdk.js';
import { CopilotSdkProvider } from '../../src/agent/providers/copilot-sdk.js';
import { CursorAcpProvider } from '../../src/agent/providers/cursor-acp.js';
import { CursorHeadlessProvider } from '../../src/agent/providers/cursor-headless.js';
import { OpenCodeSdkProvider } from '../../src/agent/providers/opencode-sdk.js';
import { OpenCodeV1CliProvider } from '../../src/agent/providers/opencode-v1-compat.js';
import { QoderSdkProvider } from '../../src/agent/providers/qoder-sdk.js';
import {
  CONNECTION_MODES,
  PROVIDER_ERROR_CODES,
  SESSION_OWNERSHIP,
  type AgentMessage,
  type MessageDelta,
  type ProviderError,
  type TransportProvider,
} from '../../src/agent/transport-provider.js';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import { isQoderCliAuthConfirmedInProcess, markQoderCliAuthConfirmed } from '../../src/agent/qoder-sdk-config.js';
import { AGY_SDK_PROVIDER_ID } from '../../shared/agent-types.js';

function createMockProvider(overrides: {
  id?: string;
  send?: TransportProvider['send'];
  refreshAuthAfterLogin?: TransportProvider['refreshAuthAfterLogin'];
} = {}) {
  const errorCallbacks: Array<(sessionId: string, error: ProviderError) => void> = [];
  const completeCallbacks: Array<(sessionId: string, msg: AgentMessage) => void> = [];
  const deltaCallbacks: Array<(sessionId: string, delta: MessageDelta) => void> = [];
  const callOrder: string[] = [];

  const provider: TransportProvider = {
    id: overrides.id ?? 'mock-auth-provider',
    connectionMode: CONNECTION_MODES.LOCAL_SDK,
    sessionOwnership: SESSION_OWNERSHIP.LOCAL,
    capabilities: {
      streaming: true,
      toolCalling: false,
      approval: false,
      sessionRestore: true,
      multiTurn: true,
      attachments: false,
    },
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    createSession: vi.fn(async (cfg) => cfg.sessionKey),
    endSession: vi.fn(async () => {}),
    send: vi.fn(async (...args: Parameters<TransportProvider['send']>) => {
      callOrder.push('send');
      if (overrides.send) return await overrides.send(...args);
    }),
    refreshAuthAfterLogin: vi.fn(async (opts) => {
      callOrder.push(`refresh:${opts?.source ?? 'none'}`);
      if (overrides.refreshAuthAfterLogin) return await overrides.refreshAuthAfterLogin(opts);
    }),
    onDelta: (cb) => { deltaCallbacks.push(cb); return () => {}; },
    onComplete: (cb) => { completeCallbacks.push(cb); return () => {}; },
    onError: (cb) => { errorCallbacks.push(cb); return () => {}; },
    onToolCall: () => () => {},
    onSessionInfo: () => () => {},
    onStatus: () => () => {},
    onApproval: () => () => {},
    respondApproval: vi.fn(async () => {}),
  };

  return {
    provider,
    callOrder,
    emitError: (sid: string, err: ProviderError) => errorCallbacks.forEach((cb) => cb(sid, err)),
    emitComplete: (sid: string, text = 'ok') => completeCallbacks.forEach((cb) => cb(sid, {
      id: `m_${Date.now()}`,
      sessionId: sid,
      kind: 'text',
      role: 'assistant',
      content: text,
      timestamp: Date.now(),
      status: 'complete',
    })),
  };
}

describe('post-login auth recovery', () => {
  it('invokes refreshAuthAfterLogin({ source: "retry" }) before next send after AUTH_FAILED and clears state on success', async () => {
    const mock = createMockProvider();
    const statuses: string[] = [];
    const runtime = new TransportSessionRuntime(mock.provider, 'deck_auth_retry_1', {
      onStatusChange: (s) => statuses.push(s),
    });
    await runtime.initialize({ sessionKey: 'deck_auth_retry_1', cwd: '/tmp' });

    // First send fails with AUTH_FAILED.
    expect(runtime.send('first')).toBe('sent');
    await vi.waitFor(() => expect(mock.provider.send).toHaveBeenCalledTimes(1));
    mock.emitError('deck_auth_retry_1', {
      code: PROVIDER_ERROR_CODES.AUTH_FAILED,
      message: '401 Unauthorized',
      recoverable: false,
    });
    expect(runtime.getStatus()).toBe('error');
    expect(runtime.lastProviderError?.code).toBe(PROVIDER_ERROR_CODES.AUTH_FAILED);

    // User logs in externally (no modal) and retries on the SAME session.
    mock.callOrder.length = 0;
    expect(runtime.send('retry after external login')).toBe('sent');
    await vi.waitFor(() => expect(mock.provider.send).toHaveBeenCalledTimes(2));
    expect(mock.callOrder).toEqual(['refresh:retry', 'send']);

    // Turn completes cleanly -> subsequent send does NOT call refreshAuthAfterLogin again.
    mock.emitComplete('deck_auth_retry_1', 'recovered');
    mock.callOrder.length = 0;
    expect(runtime.send('normal followup')).toBe('sent');
    await vi.waitFor(() => expect(mock.provider.send).toHaveBeenCalledTimes(3));
    expect(mock.callOrder).toEqual(['send']);
  });

  it('does NOT continue to provider.send() when /stop arrives while waiting on pre-send refreshAuthAfterLogin', async () => {
    let resolveRefresh!: () => void;
    const mock = createMockProvider({
      refreshAuthAfterLogin: () => new Promise<void>((resolve) => {
        resolveRefresh = resolve;
      }),
    });
    const runtime = new TransportSessionRuntime(mock.provider, 'deck_auth_stop_1');
    await runtime.initialize({ sessionKey: 'deck_auth_stop_1', cwd: '/tmp' });

    // Seed AUTH_FAILED error.
    expect(runtime.send('first')).toBe('sent');
    await vi.waitFor(() => expect(mock.provider.send).toHaveBeenCalledTimes(1));
    mock.emitError('deck_auth_stop_1', {
      code: PROVIDER_ERROR_CODES.AUTH_FAILED,
      message: '401',
      recoverable: false,
    });

    // Second send blocks inside refreshAuthAfterLogin.
    expect(runtime.send('second')).toBe('sent');
    await vi.waitFor(() => expect(mock.provider.refreshAuthAfterLogin).toHaveBeenCalledTimes(1));
    expect(mock.provider.send).toHaveBeenCalledTimes(1);

    // User presses /stop while waiting on auth refresh.
    await runtime.cancel();
    resolveRefresh();
    await new Promise((r) => setTimeout(r, 25));

    // Late refresh completion must NOT dispatch provider.send().
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(runtime.getStatus()).toBe('idle');
  });

  it('does NOT trigger refreshAuthAfterLogin on ordinary non-auth errors', async () => {
    const mock = createMockProvider();
    const runtime = new TransportSessionRuntime(mock.provider, 'deck_non_auth_1');
    await runtime.initialize({ sessionKey: 'deck_non_auth_1', cwd: '/tmp' });

    for (const code of [PROVIDER_ERROR_CODES.PROVIDER_ERROR, PROVIDER_ERROR_CODES.RATE_LIMITED, PROVIDER_ERROR_CODES.CANCELLED]) {
      expect(runtime.send(`msg-${code}`)).toBe('sent');
      const expectedSends = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length + 1;
      await vi.waitFor(() => expect(mock.provider.send).toHaveBeenCalledTimes(expectedSends));
      mock.emitError('deck_non_auth_1', { code, message: 'non-auth', recoverable: false });
    }

    expect(runtime.send('after non-auth')).toBe('sent');
    await vi.waitFor(() => expect(mock.provider.send).toHaveBeenCalledTimes(4));
    expect(mock.provider.refreshAuthAfterLogin).not.toHaveBeenCalled();
  });

  it('clearAuthFailedState clears idle AUTH_FAILED back to idle without interrupting busy or non-auth runtimes', async () => {
    const mock = createMockProvider();
    const runtime = new TransportSessionRuntime(mock.provider, 'deck_clear_auth_1');
    await runtime.initialize({ sessionKey: 'deck_clear_auth_1', cwd: '/tmp' });

    // Trigger AUTH_FAILED.
    expect(runtime.send('first')).toBe('sent');
    await vi.waitFor(() => expect(mock.provider.send).toHaveBeenCalledTimes(1));
    mock.emitError('deck_clear_auth_1', {
      code: PROVIDER_ERROR_CODES.AUTH_FAILED,
      message: '401',
      recoverable: false,
    });
    expect(runtime.getStatus()).toBe('error');

    // Simulate modal login succeeded: clears error + returns to idle + skips redundant retry refresh.
    expect(runtime.clearAuthFailedState({ providerAuthRefreshed: true })).toBe(true);
    expect(runtime.getStatus()).toBe('idle');
    expect(runtime.lastProviderError).toBeNull();

    mock.callOrder.length = 0;
    expect(runtime.send('after modal login')).toBe('sent');
    await vi.waitFor(() => expect(mock.provider.send).toHaveBeenCalledTimes(2));
    expect(mock.callOrder).toEqual(['send']);

    // While busy, clearAuthFailedState refuses to disturb turn.
    expect(runtime.clearAuthFailedState({ providerAuthRefreshed: true })).toBe(false);

    // Non-auth error is NOT cleared.
    mock.emitError('deck_clear_auth_1', {
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message: 'boom',
      recoverable: false,
    });
    expect(runtime.getStatus()).toBe('error');
    expect(runtime.clearAuthFailedState({ providerAuthRefreshed: true })).toBe(false);
    expect(runtime.getStatus()).toBe('error');
  });

  it('KimiSdkProvider (perSessionTransport: true) disposes already-loaded idle isolated sessions and defers busy sessions', async () => {
    const provider = new KimiSdkProvider({
      id: AGY_SDK_PROVIDER_ID,
      displayName: 'AGY Test',
      binaryName: 'agy',
      acpArgs: ['--acp'],
      perSessionTransport: true,
    } as never);
    const internals = provider as unknown as {
      config: Record<string, unknown> | null;
      sessions: Map<string, Record<string, unknown>>;
      disposeIsolatedSession: (state: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<void>;
    };
    internals.config = { cwd: '/tmp' };

    const disposeSpy = vi.spyOn(internals, 'disposeIsolatedSession').mockResolvedValue(undefined);
    const loadedIdleUnauth = {
      routeId: 's-idle-loaded',
      loaded: true,
      promptInFlight: false,
      replaying: false,
      hasSuccessfulTurn: false,
      incognito: false,
      acpSessionId: 'pre-login-acp-id',
      isolatedTransport: { connection: {}, child: {} },
    };
    const busySession = {
      routeId: 's-busy',
      loaded: true,
      promptInFlight: true,
      replaying: false,
      hasSuccessfulTurn: true,
      incognito: false,
      acpSessionId: 'busy-acp-id',
      isolatedTransport: { connection: {}, child: {} },
    };
    const resumedIdle = {
      routeId: 's-resumed',
      loaded: true,
      promptInFlight: false,
      replaying: false,
      hasSuccessfulTurn: true,
      incognito: false,
      acpSessionId: 'resumed-acp-id',
      isolatedTransport: { connection: {}, child: {} },
    };
    internals.sessions.set('s-idle-loaded', loadedIdleUnauth);
    internals.sessions.set('s-busy', busySession);
    internals.sessions.set('s-resumed', resumedIdle);

    await provider.refreshAuthAfterLogin();

    expect(disposeSpy).toHaveBeenCalledTimes(2);
    expect(disposeSpy).toHaveBeenCalledWith(loadedIdleUnauth, { preserveResumeId: false, removeSession: false });
    expect(disposeSpy).toHaveBeenCalledWith(resumedIdle, { preserveResumeId: true, removeSession: false });
    expect(busySession).toMatchObject({ pendingAuthRecycle: true });
  });

  it('KimiSdkProvider (perSessionTransport: false / CodeBuddy) clears never-succeeded acpSessionId on auth_refreshed and deferred_drain while preserving resumed sessions', async () => {
    const provider = new KimiSdkProvider(CODEBUDDY_CN_PROFILE);
    const internals = provider as unknown as {
      config: Record<string, unknown> | null;
      sessions: Map<string, Record<string, unknown>>;
      pendingSharedRecycle: boolean;
      pendingSharedAuthReset: boolean;
      teardownChild: () => Promise<void>;
      startAcpServer: () => Promise<void>;
      recycleSharedAcpServer: (reason: string) => Promise<void>;
      hasActiveSharedSessionWork: () => boolean;
      releaseAcpRoute: (acpSessionId: string, routeId: string) => boolean;
    };
    internals.config = { cwd: '/tmp' };
    vi.spyOn(internals, 'teardownChild').mockResolvedValue(undefined);
    vi.spyOn(internals, 'startAcpServer').mockResolvedValue(undefined);
    const releaseSpy = vi.spyOn(internals, 'releaseAcpRoute').mockReturnValue(true);

    const unsucceeded = {
      routeId: 'cb-new',
      acpSessionId: 'cb-pre-login',
      hasSuccessfulTurn: false,
      loaded: false,
      promptInFlight: false,
      replaying: false,
      activePromptGenerations: new Set(),
      toolCalls: new Map(),
      emittedToolSignatures: new Map(),
      lastStatusSignature: null,
      lastActivityAt: Date.now(),
    };
    const resumed = {
      routeId: 'cb-resumed',
      acpSessionId: 'cb-history',
      hasSuccessfulTurn: true,
      loaded: false,
      promptInFlight: false,
      replaying: false,
      activePromptGenerations: new Set(),
      toolCalls: new Map(),
      emittedToolSignatures: new Map(),
      lastStatusSignature: null,
      lastActivityAt: Date.now(),
    };
    internals.sessions.set('cb-new', unsucceeded);
    internals.sessions.set('cb-resumed', resumed);

    // Case 1: busy during refreshAuthAfterLogin -> deferred_drain still preserves auth reset!
    let busy = true;
    vi.spyOn(internals, 'hasActiveSharedSessionWork').mockImplementation(() => busy);
    await provider.refreshAuthAfterLogin();
    expect(internals.pendingSharedRecycle).toBe(true);
    expect(internals.pendingSharedAuthReset).toBe(true);
    expect(unsucceeded.acpSessionId).toBe('cb-pre-login');

    // Now drained -> deferred_drain executes and clears ONLY the never-succeeded session id.
    busy = false;
    await internals.recycleSharedAcpServer('deferred_drain');
    expect(unsucceeded.acpSessionId).toBeUndefined();
    expect(releaseSpy).toHaveBeenCalledWith('cb-pre-login', 'cb-new');
    expect(resumed.acpSessionId).toBe('cb-history');
    expect(internals.pendingSharedAuthReset).toBe(false);
  });

  it('KimiSdkProvider createSession marks sessions initialized with config.resumeId as hasSuccessfulTurn: true', async () => {
    const provider = new KimiSdkProvider(CODEBUDDY_CN_PROFILE);
    const sid = await provider.createSession({
      sessionKey: 'cb-with-resume',
      cwd: '/tmp',
      resumeId: 'hist-123',
    });
    const state = (provider as unknown as { sessions: Map<string, { hasSuccessfulTurn?: boolean }> }).sessions.get(sid);
    expect(state?.hasSuccessfulTurn).toBe(true);

    const freshSid = await provider.createSession({
      sessionKey: 'cb-fresh',
      cwd: '/tmp',
    });
    const freshState = (provider as unknown as { sessions: Map<string, { hasSuccessfulTurn?: boolean }> }).sessions.get(freshSid);
    expect(freshState?.hasSuccessfulTurn).toBe(false);
  });

  it('exposes and safely runs refreshAuthAfterLogin across all other persistent transport providers', async () => {
    const claude = new ClaudeCodeSdkProvider();
    const claudeCli = new ClaudeCodeCliSdkProvider();
    const codex = new CodexSdkProvider();
    const copilot = new CopilotSdkProvider();
    const cursorAcp = new CursorAcpProvider();
    const cursorHeadless = new CursorHeadlessProvider();
    const openCode = new OpenCodeSdkProvider();
    const openCodeV1 = new OpenCodeV1CliProvider();
    const qoder = new QoderSdkProvider();

    for (const p of [claude, claudeCli, codex, copilot, cursorAcp, cursorHeadless, openCode, openCodeV1, qoder]) {
      expect(typeof p.refreshAuthAfterLogin).toBe('function');
    }

    // ClaudeCodeSdkProvider clears idle localAuthContext without disturbing busy query.
    const claudeInternals = claude as unknown as {
      config: Record<string, unknown> | null;
      sessions: Map<string, Record<string, unknown>>;
    };
    claudeInternals.config = {};
    const idleClaude = { routeId: 'c1', currentQuery: null, authRefreshRetryPending: false, localAuthContext: { authenticated: false, reusable: false }, env: {} };
    const busyClaude = { routeId: 'c2', currentQuery: {}, authRefreshRetryPending: false, localAuthContext: { authenticated: true, reusable: true }, env: {} };
    claudeInternals.sessions.set('c1', idleClaude);
    claudeInternals.sessions.set('c2', busyClaude);
    await claude.refreshAuthAfterLogin();
    expect(idleClaude.localAuthContext).toBeUndefined();
    expect(busyClaude.localAuthContext).toEqual({ authenticated: true, reusable: true });

    // CursorAcpProvider clears caches and defers teardown when a turn is in flight.
    const cursorInternals = cursorAcp as unknown as {
      config: Record<string, unknown> | null;
      cachedModels: unknown[] | null;
      pendingAuthRefresh: boolean;
      sessions: Map<string, Record<string, unknown>>;
      teardownChildProcess: () => Promise<void>;
    };
    cursorInternals.config = {};
    cursorInternals.cachedModels = [{ id: 'm1' }];
    const teardownSpy = vi.spyOn(cursorInternals, 'teardownChildProcess').mockResolvedValue(undefined);
    cursorInternals.sessions.set('cu1', { promptInFlight: true, boundConnectionGeneration: 1 });
    await cursorAcp.refreshAuthAfterLogin();
    expect(cursorInternals.cachedModels).toBeNull();
    expect(cursorInternals.pendingAuthRefresh).toBe(true);
    expect(teardownSpy).not.toHaveBeenCalled();

    cursorInternals.sessions.set('cu1', { promptInFlight: false, boundConnectionGeneration: 1 });
    await cursorAcp.refreshAuthAfterLogin();
    expect(cursorInternals.pendingAuthRefresh).toBe(false);
    expect(teardownSpy).toHaveBeenCalledTimes(1);

    // CopilotSdkProvider defers when a session is busy.
    const copilotInternals = copilot as unknown as {
      config: Record<string, unknown> | null;
      sdk: Record<string, unknown> | null;
      pendingAuthRefresh: boolean;
      sessions: Map<string, Record<string, unknown>>;
    };
    copilotInternals.config = {};
    copilotInternals.sdk = {};
    copilotInternals.sessions.set('cp1', { busy: true, pendingApprovals: new Map(), rotationInProgress: false });
    await copilot.refreshAuthAfterLogin();
    expect(copilotInternals.pendingAuthRefresh).toBe(true);

    // OpenCodeSdkProvider delegates to v1Delegate without bumping epoch when busy.
    const ocInternals = openCode as unknown as {
      v1Delegate: { refreshAuthAfterLogin: () => Promise<void> } | null;
      openCodeCredentialEpoch: number;
      sessions: Map<string, Record<string, unknown>>;
    };
    const delegateRefresh = vi.fn(async () => {});
    ocInternals.v1Delegate = { refreshAuthAfterLogin: delegateRefresh };
    ocInternals.openCodeCredentialEpoch = 5;
    ocInternals.sessions.set('oc1', { busy: true, activeTurnParams: null });
    await openCode.refreshAuthAfterLogin();
    expect(delegateRefresh).toHaveBeenCalledTimes(1);
    expect(ocInternals.openCodeCredentialEpoch).toBe(5);
    ocInternals.sessions.clear();
    await openCode.refreshAuthAfterLogin();
    expect(ocInternals.openCodeCredentialEpoch).toBe(6);

    // CodexSdkProvider, ClaudeCodeCliSdkProvider, CursorHeadlessProvider, OpenCodeV1CliProvider run cleanly.
    await codex.refreshAuthAfterLogin();
    await claudeCli.refreshAuthAfterLogin();
    await cursorHeadless.refreshAuthAfterLogin();
    await openCodeV1.refreshAuthAfterLogin();

    // QoderSdkProvider does NOT blindly mark confirmed on source: 'retry'.
    markQoderCliAuthConfirmed(false);
    await qoder.refreshAuthAfterLogin({ source: 'retry' });
    expect(isQoderCliAuthConfirmedInProcess()).toBe(false);
    markQoderCliAuthConfirmed(false);
  });
});

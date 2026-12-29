import { describe, expect, it, vi } from 'vitest';
import { CODEBUDDY_CN_PROFILE } from '../../src/agent/providers/codebuddy.js';
import { KimiSdkProvider } from '../../src/agent/providers/kimi-sdk.js';
import { KimiV2Provider } from '../../src/agent/providers/kimi-v2.js';
import { ClaudeCodeSdkProvider } from '../../src/agent/providers/claude-code-sdk.js';
import { ClaudeCodeCliSdkProvider } from '../../src/agent/providers/claude-code-cli-sdk.js';
import { CodexSdkProvider } from '../../src/agent/providers/codex-sdk.js';
import { CopilotSdkProvider } from '../../src/agent/providers/copilot-sdk.js';
import { CursorAcpProvider } from '../../src/agent/providers/cursor-acp.js';
import { CursorHeadlessProvider } from '../../src/agent/providers/cursor-headless.js';
import { OpenCodeSdkProvider } from '../../src/agent/providers/opencode-sdk.js';
import { OpenCodeV1CliProvider } from '../../src/agent/providers/opencode-v1-compat.js';
import { QoderSdkProvider } from '../../src/agent/providers/qoder-sdk.js';
import { MuseCodeSdkProvider } from '../../src/agent/providers/muse-code-sdk.js';
import { PiProvider } from '../../src/agent/providers/pi.js';
import { DeepseekHarnessProvider } from '../../src/agent/providers/deepseek-harness.js';
import { OpenClawProvider } from '../../src/agent/providers/openclaw.js';
import { defaultOnAuthSucceeded } from '../../src/daemon/provider-auth-manager.js';
import logger from '../../src/util/logger.js';
import * as providerRegistry from '../../src/agent/provider-registry.js';
import * as sessionManager from '../../src/agent/session-manager.js';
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
      toolCalls: new Map(),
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
      toolCalls: new Map(),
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
      toolCalls: new Map(),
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
      client: Record<string, unknown> | null;
      pendingAuthRefresh: boolean;
      sessions: Map<string, Record<string, unknown>>;
    };
    copilotInternals.config = {};
    copilotInternals.sdk = {};
    copilotInternals.client = {};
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

  it('defaultOnAuthSucceeded only passes providerAuthRefreshed: true when refreshAuthAfterLogin succeeds and KimiSdkProvider propagates recycle failure', async () => {
    const clearSpy = vi.spyOn(sessionManager, 'clearAuthFailedTransportRuntimes').mockReturnValue(1);
    const getProviderSpy = vi.spyOn(providerRegistry, 'getProvider');

    getProviderSpy.mockReturnValue({
      id: 'codebuddy-cn',
      refreshAuthAfterLogin: vi.fn(async () => {}),
    } as never);
    await defaultOnAuthSucceeded('codebuddy-cn');
    expect(clearSpy).toHaveBeenLastCalledWith('codebuddy-cn', { providerAuthRefreshed: true });

    // Refresh rejects -> clears stale UI error BUT keeps providerAuthRefreshed: false so next send retries!
    getProviderSpy.mockReturnValue({
      id: 'codebuddy-cn',
      refreshAuthAfterLogin: vi.fn(async () => { throw new Error('recycle failed'); }),
    } as never);
    await defaultOnAuthSucceeded('codebuddy-cn');
    expect(clearSpy).toHaveBeenLastCalledWith('codebuddy-cn', { providerAuthRefreshed: false });

    // KimiSdkProvider must propagate recycle failure instead of swallowing it.
    const kimi = new KimiSdkProvider(CODEBUDDY_CN_PROFILE);
    const kimiInternals = kimi as unknown as {
      config: Record<string, unknown> | null;
      recycleSharedAcpServer: () => Promise<void>;
    };
    kimiInternals.config = { cwd: '/tmp' };
    vi.spyOn(kimiInternals, 'recycleSharedAcpServer').mockRejectedValue(new Error('spawn failed'));
    await expect(kimi.refreshAuthAfterLogin()).rejects.toThrow('spawn failed');

    clearSpy.mockRestore();
    getProviderSpy.mockRestore();
  });

  it('KimiV2Provider (actual registered kimi-sdk) recycles only auth-failed/default entries, defers busy entries, and preserves resumed session IDs', async () => {
    const provider = new KimiV2Provider();
    const internals = provider as unknown as {
      connections: Map<string, Record<string, unknown>>;
      sessions: Map<string, Record<string, unknown>>;
      acpToRoute: Map<string, string>;
      teardownConnectionEntry: (entry: Record<string, unknown>) => Promise<void>;
    };
    const teardownSpy = vi.spyOn(internals, 'teardownConnectionEntry').mockResolvedValue(undefined);

    const authFailedEntry = {
      routeKey: 'default-route',
      generation: 1,
      inFlightOps: 0,
      connectingWaiters: 0,
      connectingPromise: null,
      lastErrorCode: PROVIDER_ERROR_CODES.AUTH_FAILED,
      activePresetShareDir: null,
      pendingAuthRecycle: false,
      cachedModels: { models: [] },
      cachedModelsAt: 123,
    };
    const healthyPresetEntry = {
      routeKey: 'preset-route',
      generation: 1,
      inFlightOps: 0,
      connectingWaiters: 0,
      connectingPromise: null,
      lastErrorCode: null,
      activePresetShareDir: '/tmp/preset',
      pendingAuthRecycle: false,
      cachedModels: { models: [] },
      cachedModelsAt: 123,
    };
    const busyAuthFailedEntry = {
      routeKey: 'busy-route',
      generation: 2,
      inFlightOps: 1,
      connectingWaiters: 0,
      connectingPromise: null,
      lastErrorCode: PROVIDER_ERROR_CODES.AUTH_FAILED,
      activePresetShareDir: null,
      pendingAuthRecycle: false,
      cachedModels: { models: [] },
      cachedModelsAt: 123,
    };
    internals.connections.set('default-route', authFailedEntry);
    internals.connections.set('preset-route', healthyPresetEntry);
    internals.connections.set('busy-route', busyAuthFailedEntry);

    const freshSession = {
      sessionKey: 'k-fresh',
      boundEnvKey: 'default-route',
      boundConnectionGeneration: 1,
      providerSessionId: 'pre-login-k-id',
      reportedResumeId: 'pre-login-k-id',
      hasSuccessfulTurn: false,
      promptInFlight: false,
      systemTextInjected: true,
    };
    const resumedSession = {
      sessionKey: 'k-resumed',
      boundEnvKey: 'default-route',
      boundConnectionGeneration: 1,
      providerSessionId: 'hist-k-id',
      reportedResumeId: 'hist-k-id',
      hasSuccessfulTurn: true,
      promptInFlight: false,
      systemTextInjected: true,
    };
    internals.sessions.set('k-fresh', freshSession);
    internals.sessions.set('k-resumed', resumedSession);
    internals.acpToRoute.set('pre-login-k-id', 'k-fresh');
    internals.acpToRoute.set('hist-k-id', 'k-resumed');

    await provider.refreshAuthAfterLogin();

    expect(teardownSpy).toHaveBeenCalledTimes(1);
    expect(teardownSpy).toHaveBeenCalledWith(authFailedEntry);
    expect(freshSession.providerSessionId).toBe('');
    expect(freshSession.boundConnectionGeneration).toBe(0);
    expect(internals.acpToRoute.has('pre-login-k-id')).toBe(false);
    expect(resumedSession.providerSessionId).toBe('hist-k-id');
    expect(resumedSession.boundConnectionGeneration).toBe(0);
    expect(busyAuthFailedEntry.pendingAuthRecycle).toBe(true);
    expect(healthyPresetEntry.pendingAuthRecycle).toBe(false);
  });

  it('KimiSdkProvider (AGY) protects healthy incognito sessions, recycles unsucceeded incognito transport without disposing, and defers sessions with background tasks', async () => {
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
      teardownIsolatedTransportSlot: (transport: Record<string, unknown>) => Promise<void>;
    };
    internals.config = { cwd: '/tmp' };
    const slotTeardownSpy = vi.spyOn(internals, 'teardownIsolatedTransportSlot').mockResolvedValue(undefined);

    const healthyIncognito = {
      routeId: 'agy-incog-ok',
      incognito: true,
      disposed: false,
      loaded: true,
      promptInFlight: false,
      replaying: false,
      hasSuccessfulTurn: true,
      acpSessionId: 'incog-live-id',
      toolCalls: new Map(),
      isolatedTransport: { connection: {}, child: {}, sourceHome: '/tmp/home' },
    };
    const unsucceededIncognito = {
      routeId: 'agy-incog-new',
      incognito: true,
      disposed: false,
      loaded: true,
      promptInFlight: false,
      replaying: false,
      hasSuccessfulTurn: false,
      acpSessionId: 'incog-pre-login-id',
      toolCalls: new Map(),
      isolatedTransport: { connection: {}, child: {}, sourceHome: '/tmp/home' },
    };
    const bgTaskSession = {
      routeId: 'agy-bg',
      incognito: false,
      disposed: false,
      loaded: true,
      promptInFlight: false,
      replaying: false,
      hasSuccessfulTurn: true,
      acpSessionId: 'bg-id',
      toolCalls: new Map(),
      agyBackgroundTasks: new Map([['bg1', { status: 'running' }]]),
      isolatedTransport: { connection: {}, child: {} },
    };
    internals.sessions.set('agy-incog-ok', healthyIncognito);
    internals.sessions.set('agy-incog-new', unsucceededIncognito);
    internals.sessions.set('agy-bg', bgTaskSession);

    await provider.refreshAuthAfterLogin();

    // Healthy incognito stays alive & NOT disposed!
    expect(healthyIncognito.disposed).toBe(false);
    expect(healthyIncognito.acpSessionId).toBe('incog-live-id');
    // Unsucceeded incognito recycles transport slot WITHOUT setting disposed = true!
    expect(unsucceededIncognito.disposed).toBe(false);
    expect(unsucceededIncognito.acpSessionId).toBeUndefined();
    expect(slotTeardownSpy).toHaveBeenCalledTimes(1);
    // Active background task defers recycle via pendingAuthRecycle!
    expect(bgTaskSession).toMatchObject({ pendingAuthRecycle: true });
  });

  it('CopilotSdkProvider aborts swap if sibling becomes busy during nextClient.start(), keeps needsRebindAfterAuthRefresh on rebind failure, and classifies auth errors as AUTH_FAILED', async () => {
    const provider = new CopilotSdkProvider();
    let resolveNextStart!: () => void;
    const oldStop = vi.fn(async () => {});
    const nextStop = vi.fn(async () => {});
    const unsub = vi.fn();
    const internals = provider as unknown as {
      config: Record<string, unknown> | null;
      client: Record<string, unknown> | null;
      clientGeneration: number;
      pendingAuthRefresh: boolean;
      sdk: { CopilotClient: new () => Record<string, unknown> } | null;
      sessions: Map<string, Record<string, unknown>>;
      replaceSession: (...args: unknown[]) => Promise<number>;
      handleSessionEvent: (state: Record<string, unknown>, generation: number, event: Record<string, unknown>) => void;
      errorCallbacks: Array<(sessionId: string, err: ProviderError) => void>;
    };
    internals.config = {};
    internals.client = { stop: oldStop };
    internals.clientGeneration = 1;
    internals.sdk = {
      CopilotClient: class {
        start = () => new Promise<void>((res) => { resolveNextStart = res; });
        getAuthStatus = async () => ({ isAuthenticated: true });
        listModels = async () => [];
        stop = nextStop;
      },
    };
    const sibling = {
      routeId: 'cp-sib',
      sessionId: 'cp-sid',
      generation: 1,
      busy: false,
      operation: 'idle',
      pendingApprovals: new Map(),
      rotationInProgress: false,
      unsubscribes: [unsub],
      activeNotificationAdmissions: new Map(),
      session: { send: vi.fn(async () => {}) },
    };
    internals.sessions.set('cp-sib', sibling);

    // Concurrent sibling becomes busy while nextClient.start() is pending -> must NOT stop oldClient or unsub!
    const refreshP = provider.refreshAuthAfterLogin();
    sibling.busy = true;
    resolveNextStart();
    await refreshP;
    expect(oldStop).not.toHaveBeenCalled();
    expect(unsub).not.toHaveBeenCalled();
    expect(nextStop).toHaveBeenCalledTimes(1);
    expect(internals.pendingAuthRefresh).toBe(true);

    // Now idle, commit swap with failing replaceSession -> marks needsRebindAfterAuthRefresh = true!
    sibling.busy = false;
    internals.sdk = {
      CopilotClient: class {
        start = async () => {};
        getAuthStatus = async () => ({ isAuthenticated: true });
        listModels = async () => [];
        stop = async () => {};
      },
    };
    vi.spyOn(internals, 'replaceSession').mockRejectedValueOnce(new Error('temporary rebind error'));
    await expect(provider.refreshAuthAfterLogin()).rejects.toThrow('temporary rebind error');
    expect(oldStop).toHaveBeenCalledTimes(1);
    expect(sibling).toMatchObject({ needsRebindAfterAuthRefresh: true });

    // session.error emits AUTH_FAILED for explicit auth error and PROVIDER_ERROR for normal error.
    const errors: ProviderError[] = [];
    internals.errorCallbacks.push((_sid, err) => errors.push(err));
    internals.handleSessionEvent(sibling, 1, { type: 'session.error', data: { message: 'User is not authenticated' } });
    internals.handleSessionEvent(sibling, 1, { type: 'session.error', data: { message: 'model hiccup' } });
    expect(errors.map((e) => e.code)).toEqual([PROVIDER_ERROR_CODES.AUTH_FAILED, PROVIDER_ERROR_CODES.PROVIDER_ERROR]);
  });

  it('ClaudeCodeSdkProvider classifies explicit API Error: 401 as AUTH_FAILED and ordinary prose mentioning 401 as PROVIDER_ERROR', () => {
    const claude = new ClaudeCodeSdkProvider();
    const normalize = (claude as unknown as { normalizeError: (err: unknown) => ProviderError }).normalizeError.bind(claude);
    expect(normalize(new Error('API Error: 401 invalid credentials')).code).toBe(PROVIDER_ERROR_CODES.AUTH_FAILED);
    expect(normalize(new Error('Discussed HTTP 401 handling in docs')).code).toBe(PROVIDER_ERROR_CODES.PROVIDER_ERROR);
  });

  it('MuseCodeSdkProvider, PiProvider, DeepseekHarnessProvider, and OpenClawProvider expose refreshAuthAfterLogin and defer when busy', async () => {
    const muse = new MuseCodeSdkProvider();
    const pi = new PiProvider();
    const dsh = new DeepseekHarnessProvider();
    const openclaw = new OpenClawProvider();
    for (const p of [muse, pi, dsh, openclaw]) {
      expect(typeof p.refreshAuthAfterLogin).toBe('function');
    }

    // Pi protects healthy incognito and defers busy sessions.
    const piInternals = pi as unknown as {
      sessions: Map<string, Record<string, unknown>>;
      stopChild: (state: Record<string, unknown>) => Promise<void>;
    };
    const piStop = vi.spyOn(piInternals, 'stopChild').mockResolvedValue(undefined);
    const piIncog = { incognito: true, turnActive: false, child: {} };
    const piBusy = { incognito: false, turnActive: true, child: {} };
    const piIdle = { incognito: false, turnActive: false, child: {} };
    piInternals.sessions.set('pi-incog', piIncog);
    piInternals.sessions.set('pi-busy', piBusy);
    piInternals.sessions.set('pi-idle', piIdle);
    await pi.refreshAuthAfterLogin();
    expect(piStop).toHaveBeenCalledTimes(1);
    expect(piStop).toHaveBeenCalledWith(piIdle);
    expect(piBusy).toMatchObject({ pendingAuthRecycle: true });

    // DeepseekHarness defers busy sessions and stops idle children.
    const dshInternals = dsh as unknown as {
      sessions: Map<string, Record<string, unknown>>;
      stopChild: (state: Record<string, unknown>) => Promise<void>;
    };
    const dshStop = vi.spyOn(dshInternals, 'stopChild').mockResolvedValue(undefined);
    const dshBusy = { turnActive: true, child: {} };
    const dshIdle = { turnActive: false, child: {} };
    dshInternals.sessions.set('dsh-busy', dshBusy);
    dshInternals.sessions.set('dsh-idle', dshIdle);
    await dsh.refreshAuthAfterLogin();
    expect(dshStop).toHaveBeenCalledTimes(1);
    expect(dshStop).toHaveBeenCalledWith(dshIdle);
    expect(dshBusy).toMatchObject({ pendingAuthRecycle: true });

    // OpenClaw defers reconnect while runs are active and drains when idle.
    const ocInternals = openclaw as unknown as {
      config: Record<string, unknown> | null;
      intentionalDisconnect: boolean;
      pendingAuthRefresh: boolean;
      runAccumulator: Map<string, unknown>;
      maybeDrainPendingAuthRefresh: () => void;
    };
    ocInternals.config = { url: 'ws://127.0.0.1:1' };
    ocInternals.intentionalDisconnect = false;
    ocInternals.runAccumulator.set('run-1', {});
    await openclaw.refreshAuthAfterLogin();
    expect(ocInternals.pendingAuthRefresh).toBe(true);
    const ocReconnectSpy = vi.spyOn(openclaw, 'refreshAuthAfterLogin').mockResolvedValue(undefined);
    ocInternals.runAccumulator.delete('run-1');
    ocInternals.maybeDrainPendingAuthRefresh();
    expect(ocReconnectSpy).toHaveBeenCalledTimes(1);

    // Muse defers reconnect while a session is in flight.
    const museInternals = muse as unknown as {
      config: Record<string, unknown> | null;
      pendingAuthRefresh: boolean;
      sessions: Map<string, Record<string, unknown>>;
    };
    museInternals.config = {};
    museInternals.sessions.set('m1', { inFlight: true });
    await muse.refreshAuthAfterLogin();
    expect(museInternals.pendingAuthRefresh).toBe(true);
  });

  it('AGY initial AUTH_FAILED preserves incognito route for retry and drains pendingAuthRecycle on background task completion & failTurn order', async () => {
    const agy = new KimiSdkProvider({ ...CODEBUDDY_CN_PROFILE, id: AGY_SDK_PROVIDER_ID, perSessionTransport: true });
    const internals = agy as unknown as {
      config: Record<string, unknown> | null;
      sessions: Map<string, Record<string, unknown>>;
      ensureSessionReady: (sid: string, state: Record<string, unknown>) => Promise<void>;
      createFreshAcpSession: (sid: string, state: Record<string, unknown>, conn: Record<string, unknown>) => Promise<void>;
      connectionForState: (state: Record<string, unknown>) => Record<string, unknown> | null;
      teardownIsolatedTransportSlot: (transport: Record<string, unknown>) => Promise<void>;
      syncAgyStatusAfterTurn: (sid: string, state: Record<string, unknown>) => boolean;
      maybeDrainPendingAuthRecycle: (rid: string, state: Record<string, unknown>) => void;
      cancelPendingApprovals: (sid: string) => void;
      failTurn: (sid: string, state: Record<string, unknown>, err: unknown, opts?: Record<string, unknown>) => void;
      disposeIsolatedSession: (state: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<void>;
    };
    internals.config = {};
    const teardownSpy = vi.spyOn(internals, 'teardownIsolatedTransportSlot').mockResolvedValue(undefined);
    const disposeSpy = vi.spyOn(internals, 'disposeIsolatedSession').mockResolvedValue(undefined);
    vi.spyOn(internals, 'connectionForState').mockReturnValue({});
    vi.spyOn(internals, 'createFreshAcpSession').mockRejectedValueOnce({
      code: PROVIDER_ERROR_CODES.AUTH_FAILED,
      message: '401 Unauthorized',
      recoverable: false,
    });
    const incogState: Record<string, unknown> = {
      routeId: 'agy-incog-init',
      cwd: '/tmp',
      incognito: true,
      disposed: false,
      hasSuccessfulTurn: false,
      loaded: false,
      promptInFlight: false,
      replaying: false,
      acpSessionId: undefined,
      pendingAuthRecycle: false,
      agyBackgroundTasks: new Map(),
      isolatedTransport: {
        child: { killed: false, exitCode: null },
        connection: {},
        initPromise: null,
        sessionListSupported: false,
        systemPromptMetaAppendSupported: false,
        stderrTail: '',
        stderrTruncated: false,
        sourceHome: '/scoped/agy-home',
      },
    };
    internals.sessions.set('agy-incog-init', incogState);

    await expect(internals.ensureSessionReady('agy-incog-init', incogState)).rejects.toMatchObject({
      code: PROVIDER_ERROR_CODES.AUTH_FAILED,
    });
    expect(incogState.disposed).toBe(false);
    expect(incogState.acpSessionId).toBeUndefined();
    expect((incogState.isolatedTransport as { sourceHome: string }).sourceHome).toBe('/scoped/agy-home');
    expect(disposeSpy).not.toHaveBeenCalled();
    expect(teardownSpy).toHaveBeenCalledTimes(1);

    // failTurn must cancel pending approvals BEFORE calling maybeDrainPendingAuthRecycle.
    const order: string[] = [];
    vi.spyOn(internals, 'cancelPendingApprovals').mockImplementation(() => { order.push('cancelApprovals'); });
    vi.spyOn(internals, 'maybeDrainPendingAuthRecycle').mockImplementation(() => { order.push('drainRecycle'); });
    incogState.openTools = new Map();
    incogState.toolCalls = new Map();
    incogState.emittedToolSignatures = new Map();
    incogState.pendingApprovals = new Map();
    incogState.promptInFlight = true;
    incogState.promptGeneration = 1;
    (internals.failTurn as unknown as (sid: string, st: Record<string, unknown>, gen: number, err: unknown, opts?: Record<string, unknown>) => void)(
      'agy-incog-init',
      incogState,
      1,
      new Error('boom'),
      { emitError: false },
    );
    expect(order).toEqual(['cancelApprovals', 'drainRecycle']);
  });

  it('CopilotSdkProvider bounds authRefreshInFlight waits and aborts sends cancelled during refresh or rebind', async () => {
    const provider = new CopilotSdkProvider();
    const internals = provider as unknown as {
      sessions: Map<string, Record<string, unknown>>;
      authRefreshInFlight: Promise<void> | null;
      pendingAuthRefresh: boolean;
      replaceSession: (...args: unknown[]) => Promise<void>;
    };
    const oldSend = vi.fn(async () => {});
    const oldAbort = vi.fn(async () => {});
    const state: Record<string, unknown> = {
      routeId: 'cp-cxl',
      sessionId: 'cp-sid',
      busy: false,
      operation: 'idle',
      cancelRequested: false,
      cancelErrorEmitted: false,
      cancelSettlement: null,
      cancelGeneration: 0,
      needsRebindAfterAuthRefresh: false,
      pendingApprovals: new Map(),
      rotationInProgress: false,
      unsubscribes: [],
      activeNotificationAdmissions: new Map(),
      session: { send: oldSend, abort: oldAbort },
    };
    internals.sessions.set('cp-cxl', state);

    // 1) Cancel during authRefreshInFlight -> send rejects CANCELLED, zero calls to session.send.
    let resolveRefresh!: () => void;
    internals.authRefreshInFlight = new Promise<void>((res) => { resolveRefresh = res; });
    const sendP = provider.send('cp-cxl', 'hello');
    await provider.cancel('cp-cxl');
    resolveRefresh();
    await expect(sendP).rejects.toMatchObject({ code: PROVIDER_ERROR_CODES.CANCELLED });
    expect(oldSend).not.toHaveBeenCalled();

    // 2) Cancel during rebind (replaceSession) -> send rejects CANCELLED, zero calls to session.send.
    internals.authRefreshInFlight = null;
    state.cancelRequested = false;
    state.cancelErrorEmitted = false;
    state.needsRebindAfterAuthRefresh = true;
    let resolveRebind!: () => void;
    vi.spyOn(internals, 'replaceSession').mockImplementationOnce(() => new Promise<void>((res) => { resolveRebind = res; }));
    const sendRebindP = provider.send('cp-cxl', 'hello again');
    await provider.cancel('cp-cxl');
    resolveRebind();
    await expect(sendRebindP).rejects.toMatchObject({ code: PROVIDER_ERROR_CODES.CANCELLED });
    expect(oldSend).not.toHaveBeenCalled();
    expect(state.needsRebindAfterAuthRefresh).toBe(true);

    // 3) Hanging authRefreshInFlight times out boundedly instead of hanging forever.
    vi.useFakeTimers();
    try {
      state.cancelRequested = false;
      state.cancelErrorEmitted = false;
      state.needsRebindAfterAuthRefresh = false;
      internals.authRefreshInFlight = new Promise<void>(() => {});
      const timeoutP = provider.send('cp-cxl', 'bounded');
      const assertion = expect(timeoutP).rejects.toThrow(/timed out after 15000ms/i);
      await vi.advanceTimersByTimeAsync(15_000);
      await assertion;
      expect(oldSend).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      internals.authRefreshInFlight = null;
    }
  });

  it('MuseCodeSdkProvider invalidates old handles before close(), preserves MCP/onApproval on rebind, clears stale session on reconnect failure, and excludes "not exist" from AUTH_FAILED', async () => {
    const muse = new MuseCodeSdkProvider();
    const internals = muse as unknown as {
      config: Record<string, unknown> | null;
      client: Record<string, unknown> | null;
      sessionMcpScope: { run: (cfg: unknown, name: string, op: () => Promise<unknown>) => Promise<unknown> } | null;
      pendingAuthRefresh: boolean;
      sessions: Map<string, Record<string, unknown>>;
      connectWithGeneration: (cfg: Record<string, unknown>, gen: number) => Promise<void>;
    };
    const oldSendUserTurn = vi.fn(async () => ({ turnId: 't1' }));
    let resolveClose!: () => void;
    const oldClose = vi.fn(() => new Promise<void>((res) => { resolveClose = res; }));
    const onApproval = vi.fn();
    const scopeRun = vi.fn(async (_cfg: unknown, _name: string, op: () => Promise<unknown>) => op());
    const resumeSession = vi.fn(async () => ({
      sessionId: 'muse-sid-1',
      onApproval,
      sendUserTurn: vi.fn(async () => ({ turnId: 't2' })),
    }));
    internals.config = {};
    internals.client = { close: oldClose, resumeSession };
    internals.sessionMcpScope = { run: scopeRun };
    const state: Record<string, unknown> = {
      routeId: 'm-route',
      cwd: '/tmp',
      museSessionId: 'muse-sid-1',
      session: { sessionId: 'muse-sid-1', sendUserTurn: oldSendUserTurn, onApproval: vi.fn() },
      inFlight: false,
      cancelled: false,
      currentMessageId: null,
      currentText: '',
      pendingApprovals: new Map(),
      toolCalls: new Map(),
      autoApprovePermissions: false,
    };
    internals.sessions.set('m-route', state);

    // Connect fails -> old handle MUST be invalidated before close() and stay undefined after failure.
    const connectSpy = vi.spyOn(internals, 'connectWithGeneration').mockRejectedValueOnce(new Error('connect failed'));
    const failRefreshP = muse.refreshAuthAfterLogin();
    // Concurrent send while prevClient.close() is pending MUST NOT call oldSendUserTurn!
    const concurrentSendP = muse.send('m-route', 'hi');
    expect(oldSendUserTurn).not.toHaveBeenCalled();
    resolveClose();
    await expect(failRefreshP).rejects.toThrow('connect failed');
    await expect(concurrentSendP).rejects.toThrow('connect failed');
    expect(oldSendUserTurn).not.toHaveBeenCalled();
    expect(state.session).toBeUndefined();
    expect(state.museSessionId).toBe('muse-sid-1');
    expect(internals.pendingAuthRefresh).toBe(true);

    // Reconnect succeeds -> resumeSession runs through withSessionMcp AND wires onApproval.
    connectSpy.mockImplementationOnce(async () => {
      internals.client = { close: vi.fn(async () => {}), resumeSession };
      internals.sessionMcpScope = { run: scopeRun };
    });
    await muse.refreshAuthAfterLogin();
    expect(scopeRun).toHaveBeenCalledTimes(1);
    expect(onApproval).toHaveBeenCalledTimes(1);
    expect(state.needsRebindAfterAuthRefresh).toBe(false);

    // send() catch: "file does not exist" -> PROVIDER_ERROR, "not logged in" -> AUTH_FAILED.
    const resumedSession = state.session as { sendUserTurn: ReturnType<typeof vi.fn> };
    resumedSession.sendUserTurn.mockRejectedValueOnce(new Error('file does not exist'));
    await expect(muse.send('m-route', 'x')).rejects.toMatchObject({ code: PROVIDER_ERROR_CODES.PROVIDER_ERROR });
    resumedSession.sendUserTurn.mockRejectedValueOnce(new Error('not logged in'));
    await expect(muse.send('m-route', 'y')).rejects.toMatchObject({ code: PROVIDER_ERROR_CODES.AUTH_FAILED });
  });

  it('MuseCodeSdkProvider does not reconnect or overwrite a new instance when disconnected during refresh close() or connectWithGeneration()', async () => {
    const muse = new MuseCodeSdkProvider();
    const internals = muse as unknown as {
      config: Record<string, unknown> | null;
      client: Record<string, unknown> | null;
      spawned: Record<string, unknown> | null;
      connectionGeneration: number;
      pendingAuthRefresh: boolean;
      connectWithGeneration: (cfg: Record<string, unknown>, gen: number) => Promise<void>;
    };

    // Case 1: disconnect() called while prevClient.close() is pending -> zero reconnects, state stays cleared.
    let resolveClose!: () => void;
    const closeMock = vi.fn(() => new Promise<void>((res) => { resolveClose = res; }));
    const connectSpy = vi.spyOn(internals, 'connectWithGeneration').mockResolvedValue(undefined);
    internals.config = { cliPath: '/nonexistent-muse' };
    internals.client = { close: closeMock };

    const refreshP = muse.refreshAuthAfterLogin();
    await muse.disconnect();
    resolveClose();
    await refreshP;

    expect(connectSpy).not.toHaveBeenCalled();
    expect(internals.client).toBeNull();
    expect(internals.config).toBeNull();
    expect(internals.pendingAuthRefresh).toBe(false);

    // Case 2: disconnect() runs during in-flight connectWithGeneration() -> stale failure does NOT set pendingAuthRefresh.
    connectSpy.mockRestore();
    let rejectStaleConnect!: (err: Error) => void;
    const staleRefreshSpy = vi.spyOn(internals, 'connectWithGeneration').mockImplementationOnce(
      () => new Promise<void>((_res, rej) => { rejectStaleConnect = rej; }),
    );
    const newClient = { close: vi.fn(async () => {}) };
    internals.config = { cliPath: '/nonexistent-muse' };
    internals.client = { close: vi.fn(async () => {}) };
    const refresh2P = muse.refreshAuthAfterLogin();
    await vi.waitFor(() => expect(staleRefreshSpy).toHaveBeenCalledTimes(1));
    await muse.disconnect();
    // Simulate a brand-new connection installed right after disconnect.
    internals.client = newClient;
    internals.config = { cliPath: '/new-muse' };
    rejectStaleConnect(new Error('late stale connect failure'));
    await refresh2P;

    expect(internals.client).toBe(newClient);
    expect(internals.pendingAuthRefresh).toBe(false);
    staleRefreshSpy.mockRestore();
  });

  it('DeepseekHarnessProvider and PiProvider defer refresh during ensureChild and DeepSeek detachChild rejects readyPromise', async () => {
    // DeepSeek: admissionInFlight blocks refresh during ensureChild, and detachChild rejects readyPromise.
    const dsh = new DeepseekHarnessProvider();
    const dshInternals = dsh as unknown as {
      sessions: Map<string, Record<string, unknown>>;
      ensureChild: (state: Record<string, unknown>) => Promise<void>;
      stopChild: (state: Record<string, unknown>) => Promise<void>;
      detachChild: (state: Record<string, unknown>) => void;
    };
    const dshStop = vi.spyOn(dshInternals, 'stopChild').mockResolvedValue(undefined);
    let resolveDshStart!: () => void;
    vi.spyOn(dshInternals, 'ensureChild').mockImplementationOnce(() => new Promise<void>((res) => { resolveDshStart = res; }));
    const dshState: Record<string, unknown> = {
      routeId: 'dsh-adm',
      turnActive: false,
      turnGeneration: 0,
      compacting: false,
      child: { stdin: { destroyed: false, write: () => true } },
      disposed: false,
      toolNames: new Map(),
      committedSegments: [],
    };
    dshInternals.sessions.set('dsh-adm', dshState);
    const dshSendP = dsh.send('dsh-adm', 'hello');
    await dsh.refreshAuthAfterLogin();
    expect(dshStop).not.toHaveBeenCalled();
    expect(dshState.pendingAuthRecycle).toBe(true);
    resolveDshStart();
    await dshSendP;

    // DeepSeek detachChild must reject a pending readyPromise waiter.
    let rejectWaiter!: (err: Error) => void;
    const readyP = new Promise<void>((_res, rej) => { rejectWaiter = rej; });
    const detachState: Record<string, unknown> = {
      child: {},
      readyPromise: readyP,
      readySettled: false,
      rejectReady: rejectWaiter,
      resolveReady: vi.fn(),
      reader: { close: vi.fn() },
    };
    dshInternals.detachChild(detachState);
    await expect(readyP).rejects.toThrow(/detached/i);

    // Pi: admissionInFlight blocks refresh during ensureChild (GET_STATE).
    const pi = new PiProvider();
    const piInternals = pi as unknown as {
      sessions: Map<string, Record<string, unknown>>;
      ensureChild: (state: Record<string, unknown>) => Promise<void>;
      stopChild: (state: Record<string, unknown>) => Promise<void>;
      request: (state: Record<string, unknown>, cmd: unknown) => Promise<{ success: boolean; data?: unknown }>;
    };
    const piStop = vi.spyOn(piInternals, 'stopChild').mockResolvedValue(undefined);
    let resolvePiStart!: () => void;
    let piFirstStart = true;
    vi.spyOn(piInternals, 'ensureChild').mockImplementation(() => {
      if (piFirstStart) {
        piFirstStart = false;
        return new Promise<void>((res) => { resolvePiStart = res; });
      }
      return Promise.resolve();
    });
    vi.spyOn(piInternals, 'request').mockResolvedValue({ success: true, data: { disposition: 'handled' } });
    const piState: Record<string, unknown> = {
      routeId: 'pi-adm',
      piSessionId: 'pi-sid-1',
      incognito: false,
      turnActive: false,
      turnGeneration: 0,
      compacting: false,
      child: {},
      disposed: false,
      pending: new Map(),
      toolNames: new Map(),
      lastStatusSignature: null,
    };
    piInternals.sessions.set('pi-adm', piState);
    const piSendP = pi.send('pi-adm', 'hello');
    await pi.refreshAuthAfterLogin();
    expect(piStop).not.toHaveBeenCalled();
    expect(piState.pendingAuthRecycle).toBe(true);
    resolvePiStart();
    await piSendP;
  });

  it('KimiV2Provider does not leak raw routeKey/API key into logger.warn on deferred recycle failure', async () => {
    const provider = new KimiV2Provider();
    const internals = provider as unknown as {
      recycleEntryForAuth: (entry: Record<string, unknown>) => Promise<void>;
      maybeDrainPendingAuthRecycleOnEntry: (entry: Record<string, unknown>) => void;
    };
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    const secret = 'sk-test-secret-kimi-999';
    vi.spyOn(internals, 'recycleEntryForAuth').mockRejectedValueOnce(new Error('recycle boom'));
    internals.maybeDrainPendingAuthRecycleOnEntry({
      routeKey: `default|KIMI_API_KEY=${secret}`,
      generation: 3,
      pendingAuthRecycle: true,
      inFlightOps: 0,
      connectingWaiters: 0,
      connectingPromise: null,
    });
    await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(secret);
    warnSpy.mockRestore();
  });
});

import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CODEBUDDY_CHINA_DEFAULT_MODEL,
  CODEBUDDY_ENVIRONMENT_VARIABLE,
  CODEBUDDY_REGIONS,
} from '../../shared/codebuddy.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
} from '../../shared/agent-delegation.js';
import { PROVIDER_ERROR_CODES, type ProviderError } from '../../src/agent/transport-provider.js';
import {
  __setCodeBuddyDiscoveryDepsForTests,
  CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE,
  CodeBuddyChinaProvider,
  CodeBuddyInternationalProvider,
} from '../../src/agent/providers/codebuddy.js';

interface FakeSharedSpawn {
  id: number;
  env: Record<string, string | undefined> | undefined;
  child: EventEmitter & {
    killed: boolean;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    stdin: { end: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  connection: {
    newSession: ReturnType<typeof vi.fn>;
    loadSession: ReturnType<typeof vi.fn>;
    unstable_setSessionModel: ReturnType<typeof vi.fn>;
    prompt: ReturnType<typeof vi.fn>;
    cancel: ReturnType<typeof vi.fn>;
    closeSession: ReturnType<typeof vi.fn>;
  };
}

function makeFakeChild(id: number): FakeSharedSpawn['child'] {
  const child = new EventEmitter() as FakeSharedSpawn['child'];
  child.killed = false;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = { end: vi.fn() };
  child.kill = vi.fn(() => {
    child.killed = true;
    child.exitCode = 0;
    queueMicrotask(() => child.emit('exit', 0, null));
    return true;
  });
  Object.defineProperty(child, 'pid', { value: 20_000 + id });
  return child;
}

function installFakeSharedSpawner(
  provider: CodeBuddyChinaProvider | CodeBuddyInternationalProvider,
  handlers?: {
    onPrompt?: (spawn: FakeSharedSpawn, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
    onSetModel?: (spawn: FakeSharedSpawn, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
    onNewSession?: (spawn: FakeSharedSpawn, params: Record<string, unknown>, defaultResult: Record<string, unknown>) => Promise<Record<string, unknown>>;
  },
) {
  const spawns: FakeSharedSpawn[] = [];
  const tornDownIds: number[] = [];
  let sessionSeq = 0;
  const internals = provider as unknown as {
    profile: { multiplexedSessionTransport?: boolean };
    child: FakeSharedSpawn['child'] | null;
    connection: FakeSharedSpawn['connection'] | null;
    initPromise: Promise<void> | null;
    sharedConnectInFlight: Promise<void> | null;
    pendingSharedRecycle: boolean;
    pendingSharedAuthReset: boolean;
    cachedModels: Array<{ id: string }> | null;
    cachedDefaultModel: string | null;
    sessions: Map<string, { acpSessionId?: string; hasSuccessfulTurn?: boolean; loaded?: boolean; promptInFlight?: boolean }>;
    config: Record<string, unknown> | null;
    resolveEffectiveEnv: (
      state: unknown,
      ctx: { config: Record<string, unknown>; isolated?: boolean },
    ) => Record<string, string | undefined>;
    startAcpServer: (config: Record<string, unknown>, isolatedFor?: unknown) => Promise<void>;
    recycleSharedAcpServer: (reason: 'binary_changed' | 'worker_spawn_enoent' | 'deferred_drain' | 'auth_refreshed') => Promise<void>;
    teardownChild: () => Promise<void>;
    waitForAcpWrite: () => Promise<boolean>;
  };
  internals.profile = { ...internals.profile, multiplexedSessionTransport: false };

  vi.spyOn(internals, 'waitForAcpWrite').mockResolvedValue(true);
  vi.spyOn(internals, 'teardownChild').mockImplementation(async () => {
    const active = spawns.find((s) => s.child === internals.child);
    if (active) {
      tornDownIds.push(active.id);
      active.child.kill();
    }
    internals.child = null;
    internals.connection = null;
    internals.initPromise = null;
  });

  const startSpy = vi.spyOn(internals, 'startAcpServer').mockImplementation(async (config, isolatedFor) => {
    if (isolatedFor) {
      throw new Error('Unexpected isolatedFor when CodeBuddy uses shared single-ACP mode');
    }
    const id = spawns.length + 1;
    const child = makeFakeChild(id);
    const connection: FakeSharedSpawn['connection'] = {
      newSession: vi.fn(async (params: Record<string, unknown>) => {
        sessionSeq += 1;
        const defaultResult = {
          sessionId: `cb-shared-${id}-${sessionSeq}`,
          models: {
            currentModelId: 'hy4std',
            availableModels: [
              { modelId: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
              { modelId: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits' },
            ],
          },
        };
        if (handlers?.onNewSession) {
          return handlers.onNewSession(spawn, params, defaultResult);
        }
        return defaultResult;
      }),
      loadSession: vi.fn(async (params: Record<string, unknown>) => ({
        sessionId: String(params.sessionId),
        models: {
          currentModelId: 'hy4std',
          availableModels: [
            { modelId: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
            { modelId: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits' },
          ],
        },
      })),
      unstable_setSessionModel: vi.fn(async (params: Record<string, unknown>) => {
        if (handlers?.onSetModel) return handlers.onSetModel(spawn, params);
        return {};
      }),
      prompt: vi.fn(async (params: Record<string, unknown>) => {
        if (handlers?.onPrompt) return handlers.onPrompt(spawn, params);
        return { stopReason: 'end_turn' };
      }),
      cancel: vi.fn(async () => ({})),
      closeSession: vi.fn(async () => ({})),
    };
    const spawn: FakeSharedSpawn = {
      id,
      env: internals.resolveEffectiveEnv(undefined, { config, isolated: false }),
      child,
      connection,
    };
    spawns.push(spawn);
    internals.child = child;
    internals.connection = connection;
    internals.initPromise = Promise.resolve();
  });

  return { spawns, tornDownIds, internals, startSpy };
}

afterEach(() => {
  __setCodeBuddyDiscoveryDepsForTests(null);
  vi.restoreAllMocks();
});

describe('CodeBuddy shared single-ACP multi-session mode', () => {
  it('disables perSessionTransport and perSessionModelProbe on both regions while keeping separate pinned processes and Windows env dedup', async () => {
    const china = new CodeBuddyChinaProvider();
    const intl = new CodeBuddyInternationalProvider();

    expect((china as unknown as { profile: { perSessionTransport?: boolean; perSessionModelProbe?: boolean; defaultModel?: string } }).profile).toMatchObject({
      defaultModel: CODEBUDDY_CHINA_DEFAULT_MODEL,
    });
    expect((china as unknown as { profile: { perSessionTransport?: boolean } }).profile.perSessionTransport).toBeFalsy();
    expect((china as unknown as { profile: { perSessionModelProbe?: boolean } }).profile.perSessionModelProbe).toBeFalsy();
    expect((intl as unknown as { profile: { perSessionTransport?: boolean } }).profile.perSessionTransport).toBeFalsy();
    expect((intl as unknown as { profile: { perSessionModelProbe?: boolean } }).profile.perSessionModelProbe).toBeFalsy();
    expect(china.capabilities.activeDelegationNotification).toBe(AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE);
    expect(intl.capabilities.activeDelegationNotification).toBe(AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE);

    const cnHarness = installFakeSharedSpawner(china);
    const intlHarness = installFakeSharedSpawner(intl);

    // Connect both regions with conflicting caller env vars (including Windows case variants).
    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await china.connect({
        binaryPath: '/opt/codebuddy-cn',
        env: {
          codebuddy_internet_environment: CODEBUDDY_REGIONS.INTERNATIONAL,
          CODEBUDDY_CODE_MESSAGE_QUEUE_DEFERRED_DISPATCH: 'true',
          CUSTOM_FLAG: 'cn-1',
        },
      });
      await intl.connect({
        binaryPath: '/opt/codebuddy-intl',
        env: {
          codebuddy_internet_environment: CODEBUDDY_REGIONS.CHINA,
          codebuddy_code_message_queue_deferred_dispatch: 'true',
          CUSTOM_FLAG: 'intl-1',
        },
      });
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
    }

    expect(cnHarness.spawns).toHaveLength(1);
    expect(intlHarness.spawns).toHaveLength(1);
    expect(cnHarness.spawns[0]!.env?.[CODEBUDDY_ENVIRONMENT_VARIABLE]).toBe(CODEBUDDY_REGIONS.CHINA);
    expect(cnHarness.spawns[0]!.env?.[CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE]).toBe('false');
    expect(cnHarness.spawns[0]!.env?.CUSTOM_FLAG).toBe('cn-1');
    expect(Object.keys(cnHarness.spawns[0]!.env ?? {}).filter((k) => k.toUpperCase() === CODEBUDDY_ENVIRONMENT_VARIABLE.toUpperCase())).toEqual([CODEBUDDY_ENVIRONMENT_VARIABLE]);

    expect(intlHarness.spawns[0]!.env?.[CODEBUDDY_ENVIRONMENT_VARIABLE]).toBe(CODEBUDDY_REGIONS.INTERNATIONAL);
    expect(intlHarness.spawns[0]!.env?.[CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE]).toBe('false');
    expect(intlHarness.spawns[0]!.env?.CUSTOM_FLAG).toBe('intl-1');
    expect(Object.keys(intlHarness.spawns[0]!.env ?? {}).filter((k) => k.toUpperCase() === CODEBUDDY_ENVIRONMENT_VARIABLE.toUpperCase())).toEqual([CODEBUDDY_ENVIRONMENT_VARIABLE]);

    // Multiple concurrent sessions + listModels() on the same provider MUST reuse the single shared ACP process.
    const [s1, s2] = await Promise.all([
      china.createSession({ sessionKey: 'cn-s1', cwd: '/tmp/cn-1', fresh: true }),
      china.createSession({ sessionKey: 'cn-s2', cwd: '/tmp/cn-2', fresh: true }),
    ]);
    expect(s1).toBeTruthy();
    expect(s2).toBeTruthy();
    const models = await china.listModels(true);
    expect(models.models.length).toBeGreaterThan(0);
    expect(cnHarness.spawns).toHaveLength(1);
    expect(intlHarness.spawns).toHaveLength(1);
  });

  it('isolates cancel() to the target session on the shared ACP process without killing sibling sessions', async () => {
    const provider = new CodeBuddyChinaProvider();
    let resolveA!: (val: Record<string, unknown>) => void;
    let resolveB!: (val: Record<string, unknown>) => void;
    const harness = installFakeSharedSpawner(provider, {
      onPrompt: async (_spawn, params) => {
        const sAAcpId = harness.internals.sessions.get('sA')?.acpSessionId;
        if (params.sessionId === sAAcpId) {
          return new Promise((r) => { resolveA = r; });
        }
        return new Promise((r) => { resolveB = r; });
      },
    });
    await provider.connect({ binaryPath: '/opt/codebuddy' });
    await provider.createSession({ sessionKey: 'sA', cwd: '/tmp/a', fresh: true });
    await provider.createSession({ sessionKey: 'sB', cwd: '/tmp/b', fresh: true });

    await provider.send('sA', 'long turn A');
    await provider.send('sB', 'long turn B');

    const sAAcpId = harness.internals.sessions.get('sA')?.acpSessionId;
    const sBAcpId = harness.internals.sessions.get('sB')?.acpSessionId;
    expect(sAAcpId).toBeTruthy();
    expect(sBAcpId).toBeTruthy();
    expect(sAAcpId).not.toBe(sBAcpId);

    await provider.cancel('sA');
    expect(harness.spawns[0]!.connection.cancel).toHaveBeenCalledTimes(1);
    expect(harness.spawns[0]!.connection.cancel).toHaveBeenCalledWith({ sessionId: sAAcpId });
    expect(harness.tornDownIds).toEqual([]);
    expect(harness.spawns[0]!.child.killed).toBe(false);

    // Sibling turn B resolves normally on the same shared child.
    resolveA({ stopReason: 'cancelled' });
    resolveB({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(harness.spawns).toHaveLength(1));
  });

  it('recycles shared ACP server on both login and retry refreshAuthAfterLogin, deferring safely while a sibling turn is active', async () => {
    const provider = new CodeBuddyChinaProvider();
    let resolveBusy!: (val: Record<string, unknown>) => void;
    const harness = installFakeSharedSpawner(provider, {
      onPrompt: async (spawn, params) => {
        const s1AcpId = harness.internals.sessions.get('s1')?.acpSessionId;
        if (spawn.id === 1 && s1AcpId && params.sessionId === s1AcpId) {
          return new Promise((r) => { resolveBusy = r; });
        }
        return { stopReason: 'end_turn' };
      },
    });
    await provider.connect({ binaryPath: '/opt/codebuddy' });
    await provider.createSession({ sessionKey: 's1', cwd: '/tmp/1', fresh: true });
    await provider.createSession({ sessionKey: 's2', cwd: '/tmp/2', fresh: true });
    await provider.listModels(true);
    expect(harness.internals.cachedModels?.length).toBeGreaterThan(0);
    expect(harness.spawns).toHaveLength(1);

    // 1. Busy sibling turn -> refreshAuthAfterLogin({ source: 'retry' }) clears model cache and DEFERS recycle.
    await provider.send('s1', 'working');
    await vi.waitFor(() => expect(resolveBusy).toBeTypeOf('function'));
    await provider.refreshAuthAfterLogin({ source: 'retry' });
    expect(harness.internals.cachedModels).toBeNull();
    expect(harness.internals.pendingSharedRecycle).toBe(true);
    expect(harness.internals.pendingSharedAuthReset).toBe(true);
    expect(harness.tornDownIds).toEqual([]);
    expect(harness.spawns).toHaveLength(1);

    // Once active turn drains, deferred recycle runs automatically on the shared server.
    resolveBusy({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(harness.spawns).toHaveLength(2));
    expect(harness.tornDownIds).toEqual([1]);
    expect(harness.internals.pendingSharedRecycle).toBe(false);
    expect(harness.internals.pendingSharedAuthReset).toBe(false);

    // 2. Idle -> refreshAuthAfterLogin({ source: 'login' }) recycles immediately.
    await provider.refreshAuthAfterLogin({ source: 'login' });
    expect(harness.spawns).toHaveLength(3);
    expect(harness.tornDownIds).toEqual([1, 2]);
  });

  it('R2-P0-3: shared stdio immediately recycles on idle setSessionAgentId async 401 before next send', async () => {
    const provider = new CodeBuddyChinaProvider();
    let armed = false;
    let rejectAsyncModel!: (err: unknown) => void;
    const harness = installFakeSharedSpawner(provider, {
      onSetModel: async (spawn) => {
        if (armed && spawn.id === 1) {
          return new Promise((_resolve, reject) => { rejectAsyncModel = reject; });
        }
        return {};
      },
    });
    await provider.connect({ binaryPath: '/opt/codebuddy' });
    await provider.createSession({ sessionKey: 's1', cwd: '/tmp/1', fresh: true });
    await provider.send('s1', 'warm turn');
    await vi.waitFor(() => expect(harness.internals.sessions.get('s1')?.hasSuccessfulTurn).toBe(true));

    // Idle session receives async 401 from setSessionAgentId -> MUST immediately recycle shared stdio server!
    armed = true;
    provider.setSessionAgentId('s1', 'hy4flash-free');
    await vi.waitFor(() => expect(rejectAsyncModel).toBeTypeOf('function'));
    rejectAsyncModel!(Object.assign(new Error('401 Unauthorized'), { status: 401 }));

    await vi.waitFor(() => expect(harness.spawns).toHaveLength(2));
    expect(harness.tornDownIds).toEqual([1]);

    // Next send succeeds immediately on spawn #2 without failing once first!
    await expect(provider.send('s1', 'after idle recycle')).resolves.toBeUndefined();
    await vi.waitFor(() => expect(harness.spawns[1]!.connection.prompt).toHaveBeenCalledTimes(1));
  });

  it('preserves pendingSharedAuthReset when auth_refreshed recycle defers after awaiting sharedConnectInFlight', async () => {
    const provider = new CodeBuddyChinaProvider();
    const harness = installFakeSharedSpawner(provider);
    await provider.connect({ binaryPath: '/opt/codebuddy' });
    await provider.createSession({ sessionKey: 's1', cwd: '/tmp/1', fresh: true });
    const s1 = harness.internals.sessions.get('s1')!;
    s1.acpSessionId = 'unsucceeded-stale-id';
    s1.hasSuccessfulTurn = false;

    let releaseConnect!: () => void;
    harness.internals.sharedConnectInFlight = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    const recyclePromise = harness.internals.recycleSharedAcpServer('auth_refreshed');
    s1.promptInFlight = true;
    releaseConnect();
    await recyclePromise;

    expect(harness.internals.pendingSharedRecycle).toBe(true);
    expect(harness.internals.pendingSharedAuthReset).toBe(true);
    expect(harness.spawns).toHaveLength(1);

    // Draining now must clear the unsucceeded session ID on recycle.
    s1.promptInFlight = false;
    await harness.internals.recycleSharedAcpServer('deferred_drain');
    expect(harness.spawns).toHaveLength(2);
    expect(s1.acpSessionId).toBeUndefined();
    expect(harness.internals.pendingSharedRecycle).toBe(false);
    expect(harness.internals.pendingSharedAuthReset).toBe(false);
  });

  it('settles AUTH_FAILED cleanly on shared prompt without hanging subsequent post-login retry', async () => {
    const provider = new CodeBuddyChinaProvider();
    const errors: ProviderError[] = [];
    provider.onError((_sid, err) => errors.push(err));
    const harness = installFakeSharedSpawner(provider, {
      onPrompt: async (spawn) => {
        if (spawn.id === 1) {
          throw Object.assign(new Error('401 Unauthorized: refresh token revoked (12153)'), { status: 401 });
        }
        return { stopReason: 'end_turn' };
      },
    });
    await provider.connect({ binaryPath: '/opt/codebuddy' });
    await provider.createSession({ sessionKey: 's1', cwd: '/tmp/1', fresh: true });

    await provider.send('s1', 'hello');
    await vi.waitFor(() => expect(errors.some((e) => e.code === PROVIDER_ERROR_CODES.AUTH_FAILED)).toBe(true));

    await provider.refreshAuthAfterLogin({ source: 'retry' });
    expect(harness.spawns).toHaveLength(2);
    // Unsucceeded session ID was cleared on auth reset, so next send gets a fresh session on the recycled server.
    expect(harness.internals.sessions.get('s1')?.acpSessionId).toBeUndefined();

    await provider.send('s1', 'hello after login');
    await vi.waitFor(() => expect(harness.spawns[1]!.connection.prompt).toHaveBeenCalledTimes(1));
  });

  it('settles AUTH_FAILED cleanly on shared model-set without hanging subsequent post-login retry', async () => {
    const provider = new CodeBuddyChinaProvider();
    const errors: ProviderError[] = [];
    provider.onError((_sid, err) => errors.push(err));
    const harness = installFakeSharedSpawner(provider, {
      onSetModel: async (spawn) => {
        if (spawn.id === 1) {
          throw Object.assign(new Error('401 Unauthorized: refresh token revoked (12153)'), { status: 401 });
        }
        return {};
      },
    });
    await provider.connect({ binaryPath: '/opt/codebuddy' });
    await provider.createSession({ sessionKey: 's1', cwd: '/tmp/1', fresh: true, agentId: 'hy4flash-free' });

    await expect(provider.send('s1', 'hello with model')).rejects.toMatchObject({
      code: PROVIDER_ERROR_CODES.AUTH_FAILED,
    });
    expect(errors.some((e) => e.code === PROVIDER_ERROR_CODES.AUTH_FAILED)).toBe(true);
    expect(harness.spawns[0]!.connection.prompt).not.toHaveBeenCalled();
    expect(harness.internals.sessions.get('s1')?.promptInFlight).toBe(false);

    await provider.refreshAuthAfterLogin({ source: 'retry' });
    expect(harness.spawns).toHaveLength(2);
    expect(harness.internals.sessions.get('s1')?.acpSessionId).toBeUndefined();

    await provider.send('s1', 'retry after login');
    await vi.waitFor(() => expect(harness.spawns[1]!.connection.prompt).toHaveBeenCalledTimes(1));
  });

  it('R3-P0-2 shared: blocks prompt and busy append when immediate setSessionAgentId AUTH_FAILED lands during send(), ignores stale/non-auth errors, and recovers history', async () => {
    const provider = new CodeBuddyChinaProvider();
    const errors: ProviderError[] = [];
    provider.onError((_sid, err) => errors.push(err));
    let rejectImmediateSetModel!: (err: unknown) => void;
    let releasePreSendSetModel!: () => void;
    let armed = false;
    let postArmCall = 0;
    const harness = installFakeSharedSpawner(provider, {
      onSetModel: async (spawn) => {
        if (!armed) return {};
        postArmCall += 1;
        if (spawn.id === 1 && postArmCall === 1) {
          // Immediate setSessionAgentId RPC — rejected asynchronously with 401 while send() is preparing.
          return new Promise((_resolve, reject) => { rejectImmediateSetModel = reject; });
        }
        if (spawn.id === 1 && postArmCall === 2) {
          // Pre-send unstable_setSessionModel inside ensureSessionReady — waits until after 401 lands, then succeeds.
          await new Promise<void>((resolve) => { releasePreSendSetModel = resolve; });
          return {};
        }
        return {};
      },
    });
    await provider.connect({ binaryPath: '/opt/codebuddy' });
    await provider.createSession({ sessionKey: 's1', cwd: '/tmp/1', fresh: true });
    // First turn succeeds so history (acpSessionId) MUST be preserved across auth recycle.
    await provider.send('s1', 'first turn');
    await vi.waitFor(() => expect(harness.internals.sessions.get('s1')?.hasSuccessfulTurn).toBe(true));
    const originalAcpId = harness.internals.sessions.get('s1')?.acpSessionId;
    expect(originalAcpId).toBeTruthy();

    // Fire immediate setSessionAgentId and send() back-to-back.
    armed = true;
    provider.setSessionAgentId('s1', 'hy4flash-free');
    const sendPromise = provider.send('s1', 'blocked turn');
    await vi.waitFor(() => {
      expect(rejectImmediateSetModel).toBeTypeOf('function');
      expect(releasePreSendSetModel).toBeTypeOf('function');
    });

    // Immediate 401 lands BEFORE pre-send RPC returns; prompt #2 MUST NOT be dispatched.
    rejectImmediateSetModel(Object.assign(new Error('401 Authentication required'), { status: 401 }));
    await Promise.resolve();
    await Promise.resolve();
    releasePreSendSetModel();

    await expect(sendPromise).rejects.toMatchObject({ code: PROVIDER_ERROR_CODES.AUTH_FAILED });
    expect(errors.some((e) => e.code === PROVIDER_ERROR_CODES.AUTH_FAILED)).toBe(true);
    expect(harness.spawns[0]!.connection.prompt).toHaveBeenCalledTimes(1);

    // Busy-append on the poisoned connection is rejected as STALE.
    await expect(provider.notifyActiveDelegation('s1', {
      notificationId: 'append-poisoned',
      delegationId: 'queue-append:append-poisoned',
      sourceSessionName: 'deck_cb_brain',
      text: 'must not send on poisoned connection',
      deliveryKind: 'queued_message',
    })).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);

    // After recycle finishes, history is recovered on spawn #2 via loadSession with preserved originalAcpId.
    await vi.waitFor(() => expect(harness.spawns).toHaveLength(2));
    await provider.send('s1', 'recovered turn');
    await vi.waitFor(() => expect(harness.spawns[1]!.connection.prompt).toHaveBeenCalledTimes(1));
    expect(harness.spawns[1]!.connection.loadSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: originalAcpId,
    }));

    // Non-auth error on immediate setSessionAgentId must NOT poison connection or trigger recycle.
    const countBeforeNonAuth = harness.spawns.length;
    provider.setSessionAgentId('s1', 'unsupported-model');
    // (spawn #2 setModel returns {} cleanly; verify stale 401 callback from spawn #1 also cannot poison spawn #2.)
    const staleReject = vi.fn();
    let resolveStale!: (v: Record<string, unknown>) => void;
    let rejectStale!: (err: unknown) => void;
    harness.spawns[1]!.connection.unstable_setSessionModel.mockImplementationOnce(() => (
      new Promise((resolve, reject) => {
        resolveStale = resolve;
        rejectStale = reject;
      })
    ));
    provider.setSessionAgentId('s1', 'non-auth-test');
    await vi.waitFor(() => expect(rejectStale).toBeTypeOf('function'));
    rejectStale(new Error('Model temporarily unavailable'));
    await Promise.resolve();
    await Promise.resolve();
    expect(resolveStale).toBeTypeOf('function');
    expect(staleReject).not.toHaveBeenCalled();
    expect(harness.spawns).toHaveLength(countBeforeNonAuth);
    await provider.send('s1', 'still healthy');
    await vi.waitFor(() => expect(harness.spawns[1]!.connection.prompt).toHaveBeenCalledTimes(2));
  });

  it('defers immediate setSessionAgentId AUTH_FAILED recycle when a sibling session is active and ignores stale callbacks after recycle', async () => {
    const provider = new CodeBuddyChinaProvider();
    let resolveSibling!: (val: Record<string, unknown>) => void;
    let rejectSetModel!: (err: unknown) => void;
    let armed = false;
    const harness = installFakeSharedSpawner(provider, {
      onPrompt: async (spawn, params) => {
        const s2Id = harness.internals.sessions.get('s2')?.acpSessionId;
        if (spawn.id === 1 && s2Id && params.sessionId === s2Id) {
          return new Promise((r) => { resolveSibling = r; });
        }
        return { stopReason: 'end_turn' };
      },
      onSetModel: async (spawn) => {
        if (armed && spawn.id === 1) {
          return new Promise((_resolve, reject) => { rejectSetModel = reject; });
        }
        return {};
      },
    });
    await provider.connect({ binaryPath: '/opt/codebuddy' });
    await provider.createSession({ sessionKey: 's1', cwd: '/tmp/1', fresh: true });
    await provider.createSession({ sessionKey: 's2', cwd: '/tmp/2', fresh: true });
    await provider.send('s1', 's1 warm');
    await vi.waitFor(() => expect(harness.internals.sessions.get('s1')?.hasSuccessfulTurn).toBe(true));

    // Start long-lived sibling turn s2.
    await provider.send('s2', 'sibling busy');
    await vi.waitFor(() => expect(resolveSibling).toBeTypeOf('function'));

    // Immediate setSessionAgentId 401 on s1 MUST defer recycle rather than kill sibling s2.
    armed = true;
    provider.setSessionAgentId('s1', 'hy4flash-free');
    await vi.waitFor(() => expect(rejectSetModel).toBeTypeOf('function'));
    rejectSetModel(Object.assign(new Error('401 Unauthorized'), { status: 401 }));
    await vi.waitFor(() => expect(harness.internals.pendingSharedRecycle).toBe(true));
    expect(harness.internals.pendingSharedAuthReset).toBe(true);
    expect(harness.spawns).toHaveLength(1);
    expect(harness.tornDownIds).toEqual([]);

    // Once sibling s2 drains, deferred recycle runs cleanly.
    resolveSibling({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(harness.spawns).toHaveLength(2));
    expect(harness.tornDownIds).toEqual([1]);

    // Reload s1 on spawn #2, then verify stale 401 callback from spawn #2 after recycle MUST NOT poison spawn #3.
    await provider.send('s1', 'reload on spawn 2');
    await vi.waitFor(() => expect(harness.internals.sessions.get('s1')?.loaded).toBe(true));
    let rejectOldCallback!: (err: unknown) => void;
    harness.spawns[1]!.connection.unstable_setSessionModel.mockImplementationOnce(() => (
      new Promise((_resolve, reject) => { rejectOldCallback = reject; })
    ));
    provider.setSessionAgentId('s1', 'before-manual-recycle');
    await vi.waitFor(() => expect(rejectOldCallback).toBeTypeOf('function'));
    await provider.refreshAuthAfterLogin({ source: 'login' });
    expect(harness.spawns).toHaveLength(3);
    rejectOldCallback(Object.assign(new Error('401 late stale callback'), { status: 401 }));
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.spawns).toHaveLength(3);
    await provider.send('s1', 'works on spawn 3');
    await vi.waitFor(() => expect(harness.spawns[2]!.connection.prompt).toHaveBeenCalledTimes(1));
  });

  it('recycles deferred shared auth refresh once when cancel grace timer expires, and keeps waiting while another sibling is active', async () => {
    vi.useFakeTimers();
    const flush = async () => {
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
    };
    try {
      const provider = new CodeBuddyChinaProvider();
      (provider as unknown as { acpTimeoutOptions: Record<string, number> }).acpTimeoutOptions = { cancelGraceMs: 50 };
      let resolveC!: (val: Record<string, unknown>) => void;
      const harness = installFakeSharedSpawner(provider, {
        onPrompt: async (spawn, params) => {
          const bId = harness.internals.sessions.get('B')?.acpSessionId;
          const cId = harness.internals.sessions.get('C')?.acpSessionId;
          if (spawn.id === 1 && bId && params.sessionId === bId) {
            return new Promise(() => {}); // Hung forever — never settles
          }
          if (spawn.id === 1 && cId && params.sessionId === cId) {
            return new Promise((r) => { resolveC = r; });
          }
          return { stopReason: 'end_turn' };
        },
      });
      await provider.connect({ binaryPath: '/opt/codebuddy' });
      await provider.createSession({ sessionKey: 'A', cwd: '/tmp/a', fresh: true });
      await provider.createSession({ sessionKey: 'B', cwd: '/tmp/b', fresh: true });
      await provider.createSession({ sessionKey: 'C', cwd: '/tmp/c', fresh: true });

      // A is loaded and idle.
      await provider.send('A', 'warm A');
      await flush();
      expect(harness.internals.sessions.get('A')?.loaded).toBe(true);

      // B hangs forever; C is healthy and active.
      await provider.send('B', 'hang B');
      await provider.send('C', 'active C');
      await flush();
      expect(resolveC).toBeTypeOf('function');

      // Login defers recycle.
      await provider.refreshAuthAfterLogin({ source: 'login' });
      expect(harness.internals.pendingSharedRecycle).toBe(true);
      expect(harness.internals.pendingSharedAuthReset).toBe(true);
      expect(harness.spawns).toHaveLength(1);

      // Cancel B and expire grace timer — MUST still defer while C is healthy and active.
      await provider.cancel('B');
      await vi.advanceTimersByTimeAsync(100);
      await flush();
      expect(harness.spawns).toHaveLength(1);
      expect(harness.internals.pendingSharedRecycle).toBe(true);

      // Once C finishes, deferred recycle fires exactly once and resets A.loaded.
      resolveC({ stopReason: 'end_turn' });
      await vi.advanceTimersByTimeAsync(10);
      await flush();
      expect(harness.spawns).toHaveLength(2);
      expect(harness.tornDownIds).toEqual([1]);
      expect(harness.internals.sessions.get('A')?.loaded).toBe(false);
      expect(harness.internals.pendingSharedRecycle).toBe(false);
      expect(harness.internals.pendingSharedAuthReset).toBe(false);

      // Variant 2: only wedged B is active — cancel grace expiry alone triggers recycle exactly once.
      const provider2 = new CodeBuddyChinaProvider();
      (provider2 as unknown as { acpTimeoutOptions: Record<string, number> }).acpTimeoutOptions = { cancelGraceMs: 50 };
      const harness2 = installFakeSharedSpawner(provider2, {
        onPrompt: async (spawn, params) => {
          const bId = harness2.internals.sessions.get('B')?.acpSessionId;
          if (spawn.id === 1 && bId && params.sessionId === bId) {
            return new Promise(() => {});
          }
          return { stopReason: 'end_turn' };
        },
      });
      await provider2.connect({ binaryPath: '/opt/codebuddy' });
      await provider2.createSession({ sessionKey: 'A', cwd: '/tmp/a', fresh: true });
      await provider2.createSession({ sessionKey: 'B', cwd: '/tmp/b', fresh: true });
      await provider2.send('A', 'warm A');
      await flush();
      expect(harness2.internals.sessions.get('A')?.loaded).toBe(true);
      await provider2.send('B', 'hang B');
      await provider2.refreshAuthAfterLogin({ source: 'login' });
      expect(harness2.spawns).toHaveLength(1);

      await provider2.cancel('B');
      await vi.advanceTimersByTimeAsync(100);
      await flush();
      expect(harness2.spawns).toHaveLength(2);
      expect(harness2.tornDownIds).toEqual([1]);
      expect(harness2.internals.sessions.get('A')?.loaded).toBe(false);
      expect(harness2.internals.pendingSharedRecycle).toBe(false);
      expect(harness2.internals.pendingSharedAuthReset).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('triggers deferred shared recycle when the last sharedSessionReadyInFlight session finishes preparation or detaches', async () => {
    const provider = new CodeBuddyChinaProvider();
    let releaseNewSession!: () => void;
    const harness = installFakeSharedSpawner(provider, {
      onNewSession: async (spawn, _params, defaultResult) => {
        if (spawn.id === 1) {
          await new Promise<void>((resolve) => { releaseNewSession = resolve; });
        }
        return defaultResult;
      },
    });
    await provider.connect({ binaryPath: '/opt/codebuddy' });
    await provider.createSession({ sessionKey: 's1', cwd: '/tmp/1', fresh: true });

    const sendPromise = provider.send('s1', 'preparing');
    await vi.waitFor(() => expect(releaseNewSession).toBeTypeOf('function'));

    await provider.refreshAuthAfterLogin({ source: 'login' });
    expect(harness.internals.pendingSharedRecycle).toBe(true);
    expect(harness.spawns).toHaveLength(1);

    // Detach while preparation is still hung so sharedSessionReadyInFlight clears and triggers recycle.
    await provider.detachSession('s1');
    await vi.waitFor(() => expect(harness.spawns).toHaveLength(2));
    expect(harness.tornDownIds).toEqual([1]);
    releaseNewSession();
    await sendPromise.catch(() => {});
  });

  it('fences stale shared listModels() probes across refreshAuthAfterLogin, connection replacement, and RPC timeout', async () => {
    const provider = new CodeBuddyChinaProvider();
    (provider as unknown as { acpTimeoutOptions: Record<string, number> }).acpTimeoutOptions = { sessionRpcTimeoutMs: 60 };
    let resolveProbe1!: (val: Record<string, unknown>) => void;
    let resolveBusy!: (val: Record<string, unknown>) => void;
    let probeCall = 0;
    const harness = installFakeSharedSpawner(provider, {
      onPrompt: async (spawn, params) => {
        const s1Id = harness.internals.sessions.get('s1')?.acpSessionId;
        if (spawn.id === 1 && s1Id && params.sessionId === s1Id) {
          return new Promise((r) => { resolveBusy = r; });
        }
        return { stopReason: 'end_turn' };
      },
      onNewSession: async (spawn, _params, defaultResult) => {
        if (spawn.id === 1 && harness.internals.sessions.get('s1')?.acpSessionId) {
          probeCall += 1;
          if (probeCall === 1) {
            return new Promise((r) => { resolveProbe1 = r; });
          }
          if (probeCall === 2) {
            return new Promise(() => {}); // Timeout test
          }
        }
        return defaultResult;
      },
    });
    await provider.connect({ binaryPath: '/opt/codebuddy' });
    await provider.createSession({ sessionKey: 's1', cwd: '/tmp/1', fresh: true });
    await provider.send('s1', 'hold spawn 1');
    await vi.waitFor(() => expect(resolveBusy).toBeTypeOf('function'));

    // 1. Start probe #1 on spawn #1, then refreshAuthAfterLogin (keeps spawn #1 alive because s1 is busy).
    const probe1Promise = provider.listModels(true);
    await vi.waitFor(() => expect(resolveProbe1).toBeTypeOf('function'));
    await provider.refreshAuthAfterLogin({ source: 'login' });

    // Resolve stale probe #1 — MUST NOT write back stale models, and closes ONLY on spawn #1.
    resolveProbe1({
      sessionId: 'stale-probe-1',
      models: { currentModelId: 'stale-model', availableModels: [{ modelId: 'stale-model', name: 'Stale' }] },
    });
    const probe1Result = await probe1Promise;
    expect(probe1Result.models).toEqual([]);
    expect(harness.internals.cachedModels).toBeNull();
    expect(harness.spawns[0]!.connection.closeSession).toHaveBeenCalledWith({ sessionId: 'stale-probe-1' });

    // 2. Hung probe #2 times out cleanly instead of hanging forever.
    const timedOut = await provider.listModels(true);
    expect(timedOut.models).toEqual([]);
    expect(harness.internals.cachedModels).toBeNull();

    // 3. Connection replacement mid-probe: spawn #2's closeSession is NEVER called with spawn #1's probe sessionId.
    let resolveProbe3!: (val: Record<string, unknown>) => void;
    harness.spawns[0]!.connection.newSession.mockImplementationOnce(() => (
      new Promise((r) => { resolveProbe3 = r; })
    ));
    const probe3Promise = provider.listModels(true);
    await vi.waitFor(() => expect(resolveProbe3).toBeTypeOf('function'));
    resolveBusy({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(harness.spawns).toHaveLength(2));

    resolveProbe3({
      sessionId: 'stale-probe-3',
      models: { currentModelId: 'stale-model-3', availableModels: [{ modelId: 'stale-model-3', name: 'Stale 3' }] },
    });
    await probe3Promise;
    expect(harness.spawns[1]!.connection.closeSession).not.toHaveBeenCalled();
    expect(harness.internals.cachedModels).toBeNull();

    // 4. Subsequent fresh listModels() populates cache cleanly from spawn #2.
    const fresh = await provider.listModels(true);
    expect(fresh.models.map((m) => m.id)).toEqual(['hy4std', 'hy4flash-free']);
  });

  it('ignores late pre-send unstable_setSessionModel 401 after detach, cancel, or timeout so healthy siblings are never poisoned', async () => {
    const runVariant = async (mode: 'detach' | 'cancel' | 'timeout') => {
      const provider = new CodeBuddyChinaProvider();
      if (mode === 'timeout') {
        (provider as unknown as { acpTimeoutOptions: Record<string, number> }).acpTimeoutOptions = {
          modeModelRpcTimeoutMs: 40,
        };
      }
      const errors: Array<{ sid: string; code: string }> = [];
      provider.onError((sid, err) => errors.push({ sid, code: err.code }));
      let rejectHungSetModel: ((err: unknown) => void) | undefined;
      let armed = false;
      const harness = installFakeSharedSpawner(provider, {
        onSetModel: async (_spawn, params) => {
          const aId = harness.internals.sessions.get('A')?.acpSessionId;
          if (armed && aId && params.sessionId === aId) {
            return new Promise((_resolve, reject) => { rejectHungSetModel = reject; });
          }
          return {};
        },
      });
      await provider.connect({ binaryPath: '/opt/codebuddy' });
      await provider.createSession({ sessionKey: 'B', cwd: '/tmp/b', fresh: true });
      await provider.createSession({ sessionKey: 'A', cwd: '/tmp/a', fresh: true });
      await provider.send('B', 'warm B');
      await provider.send('A', 'warm A');
      await vi.waitFor(() => {
        expect(harness.internals.sessions.get('B')?.hasSuccessfulTurn).toBe(true);
        expect(harness.internals.sessions.get('A')?.hasSuccessfulTurn).toBe(true);
      });
      const promptCountBefore = harness.spawns[0]!.connection.prompt.mock.calls.length;

      armed = true;
      const aSend = provider.send('A', 'second turn A').then(
        () => undefined,
        (err: unknown) => err,
      );
      await vi.waitFor(() => expect(rejectHungSetModel).toBeTypeOf('function'));

      if (mode === 'detach') {
        await provider.detachSession('A');
        rejectHungSetModel!(Object.assign(new Error('401 late after detach'), { status: 401 }));
      } else if (mode === 'cancel') {
        await provider.cancel('A');
        rejectHungSetModel!(Object.assign(new Error('401 late after cancel'), { status: 401 }));
      } else {
        const timeoutErr = await aSend;
        expect(timeoutErr).toMatchObject({
          code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
          message: expect.stringMatching(/timed out/i),
        });
        rejectHungSetModel!(Object.assign(new Error('401 late after timeout'), { status: 401 }));
        await Promise.resolve();
        await Promise.resolve();
      }
      await aSend;

      // Healthy sibling B must NOT receive AUTH_FAILED and its prompt MUST actually dispatch on spawn #1.
      await expect(provider.send('B', 'healthy B turn')).resolves.toBeUndefined();
      expect(harness.spawns).toHaveLength(1);
      expect(harness.spawns[0]!.connection.prompt.mock.calls.length).toBe(promptCountBefore + 1);
      expect(errors.filter((e) => e.sid === 'B' && e.code === PROVIDER_ERROR_CODES.AUTH_FAILED)).toEqual([]);
      expect(harness.internals.pendingSharedRecycle).toBe(false);
    };

    await runVariant('detach');
    await runVariant('cancel');
    await runVariant('timeout');
  });
});
